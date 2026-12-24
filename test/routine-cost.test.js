// The app froze for about 1 s while rendering the task list. Half of each
// freeze was the routines' costs (Routines page, the Upcoming column): every 30 s two statements
// re-read the whole routine run history on the app's only thread, grouping and window-sorting every
// routine run (35,000 live, growing daily) to find each routine's last 10 runs, and joining every
// routine run to its daily use for the 7-day figure. Now the week is read from the last 7 days of
// use, each routine's last 10 runs from the top of a newest-first index, and the refresh runs a few
// routines at a time between requests: a list never waits for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importSeed, openDb } from '../src/db.js';
import { createRoutineCost, periodStart, routineCostFigures, setupRuns } from '../src/runs.js';
import { immediateSlices, quiet, seed, setup, threadMs } from './helpers.js';

// The figures as they were defined before the change (the reference the new reads must match).
const OLD_WEEK = `SELECT r.owner_id AS id, SUM(d.cost) AS week FROM usage_days d JOIN runs r ON r.session_id = d.session_id
  WHERE r.owner_kind = 'routine' AND d.day >= ? GROUP BY r.owner_id`;
const OLD_PER_RUN = `SELECT owner_id AS id, AVG(c) AS per_run FROM (SELECT r.owner_id, r.root_id, SUM(r.cost) AS c,
  ROW_NUMBER() OVER (PARTITION BY r.owner_id ORDER BY MAX(r.started_at) DESC) AS k FROM runs r WHERE r.owner_kind = 'routine' GROUP BY r.owner_id, r.root_id) WHERE k <= 10 GROUP BY owner_id`;

// `routines` routines with `runs` runs each, an hour apart going back, every 4th with two
// helpers (their own sessions under the run's root, started later), each with a day of use.
function history(db, { routines = 3, runs = 30, nowSec = Date.now() / 1000 } = {}) {
  setupRuns(db);
  const ids = [];
  const addType = db.prepare('INSERT INTO task_types (name, cron_job_id, enabled, schedule) VALUES (?, ?, 1, ?)');
  const addRun = db.prepare(`INSERT INTO runs (session_id, agent, source, title, root_id, parent_id, job_id, started_at, last_active, owner_kind, owner_id, owner_key, tokens, cost)
    VALUES (?, 'main', 'cron', '', ?, ?, ?, ?, ?, 'routine', ?, ?, 0, ?)`);
  const addDay = db.prepare('INSERT INTO usage_days (day, session_id, provider, account, tokens, cost) VALUES (?, ?, ?, ?, 0, ?)');
  db.transaction(() => {
    for (let r = 0; r < routines; r++) {
      const job = `job${String(r).padStart(9, '0')}`;
      const id = Number(addType.run(`Routine ${r}`, job, '*/5 * * * *').lastInsertRowid);
      ids.push(id);
      for (let k = 0; k < runs; k++) {
        const root = `cron_${job}_${k}`;
        const at = nowSec - k * 3600 - r; // an hour apart: a 1,000-run history spans six weeks
        const cost = ((k * 7 + r * 3) % 11) * 0.0137 + 0.01;
        addRun.run(root, root, null, job, at, at, id, `routine:${id}`, cost);
        addDay.run(new Date(at * 1000).toISOString().slice(0, 10), root, 'anthropic', 'a', cost);
        if (k % 4 === 0) {
          for (const h of [1, 2]) {
            const sid = `${root}_h${h}`;
            addRun.run(sid, root, root, null, at + h, at + h, id, `routine:${id}`, cost / (h + 1));
            addDay.run(new Date((at + h) * 1000).toISOString().slice(0, 10), sid, 'anthropic', 'a', cost / (h + 1));
          }
        }
      }
    }
  })();
  return ids;
}

// Every read of the run history made on this thread's own connection, as its SQL.
function historyReads(t, db) {
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1'));
  const out = [];
  for (const how of ['all', 'get', 'iterate']) {
    const real = proto[how];
    proto[how] = function (...args) {
      if (this.database === db && /\b(runs|usage_days)\b/.test(this.source)) out.push(this.source);
      return real.apply(this, args);
    };
    t.after(() => (proto[how] = real));
  }
  return out;
}

test('a routine\'s 7-day use and last-10-runs average are the same figures as before', () => {
  const { db } = setup();
  const ids = history(db, { routines: 6, runs: 23 });
  const old = new Map();
  for (const r of db.prepare(OLD_WEEK).all(periodStart('7d'))) old.set(r.id, { week: r.week, per_run: 0 });
  for (const r of db.prepare(OLD_PER_RUN).all()) old.set(r.id, { ...(old.get(r.id) || { week: 0 }), per_run: r.per_run });
  const rc = createRoutineCost(db, { log: quiet });
  rc.refreshNow();
  for (const id of ids) {
    const a = old.get(id);
    const b = rc.get(id);
    assert.ok(a.per_run > 0 && a.week > 0, 'the reference has figures');
    assert.ok(Math.abs(a.week - b.week) < 1e-9, `week of routine ${id}: ${a.week} vs ${b.week}`);
    assert.ok(Math.abs(a.per_run - b.per_run) < 1e-9, `per run of routine ${id}: ${a.per_run} vs ${b.per_run}`);
  }
  // A routine with no runs has no figures, as before.
  const lone = Number(db.prepare("INSERT INTO task_types (name, cron_job_id, enabled) VALUES ('No runs', 'job-none', 1)").run().lastInsertRowid);
  rc.refreshNow();
  assert.equal(rc.get(lone), undefined);
});

// Every statement on routine runs that the Routines page and the list run, as the database would run
// it: none may read all of the routine runs (search by owner_kind alone, a scan of runs, or a sort of them all).
test('the routine costs never read every routine run (query plans)', async (t) => {
  const { db, tasks } = setup();
  history(db, { routines: 3, runs: 12 });
  const seen = new Set();
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    if (/owner_kind\s*=\s*'routine'/.test(sql)) seen.add(sql);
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
  assert.equal((await fetch(`${base}/routines`)).status, 200);
  assert.equal((await fetch(`${base}/live-list?path=%2F`)).status, 200);
  db.prepare = prepare;
  const costs = [...seen];
  assert.ok(costs.length >= 2, `found the routine run statements (${costs.length})`);
  for (const sql of costs) {
    const n = (sql.match(/\?/g) || []).length;
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(n).fill(null)).map((r) => r.detail);
    for (const line of plan) {
      assert.doesNotMatch(line, /^SCAN (runs|r)\b/, `${sql}\n${plan.join('\n')}`);
      assert.doesNotMatch(line, /\(owner_kind=\?\)$/, `reads every routine run:\n${sql}\n${plan.join('\n')}`);
    }
  }
});

// The refresh with a big history: the list that notices the figures are old answers at once with
// the last ones, and the new figures are worked out in slices that never hold the thread long.
test('a stale refresh never holds the app\'s thread with a big run history', async () => {
  const { db } = setup();
  const ids = history(db, { routines: 40, runs: 1000 }); // 40,000 roots + 20,000 helpers
  let clock = 0;
  const rc = createRoutineCost(db, { log: quiet, now: () => clock });
  rc.refreshNow();
  const before = rc.get(ids[0]);
  clock += 31_000;
  // Each slice of the refresh is timed in this thread's own CPU time, from the turn it gets to its
  // next yield. (A timer's wall-clock gaps also counted garbage collection of the test's own big
  // history and the time the machine gave to other processes: 105-110 ms in the full suite on a
  // busy host, against slices of a few ms.)
  const slices = immediateSlices();
  const s = threadMs();
  assert.equal(rc.get(ids[0]), before, 'answers with the last figures');
  const inline = threadMs() - s;
  const held = await rc.refreshing.then(() => slices.stop()); // the last slice ends with the refresh
  assert.ok(inline < 20, `the request itself worked ${inline.toFixed(1)} ms`);
  assert.ok(held.length >= 4, `the refresh is worked out in slices, a few routines at a time (${held.length})`);
  const worst = Math.max(...held);
  assert.ok(worst < 100, `longest hold of the thread during the refresh ${worst.toFixed(1)} ms`);
  assert.ok(rc.get(ids[0]).per_run > 0 && rc.at === clock, 'refreshed');
});

// On the app's own database file the figures are worked out in a worker on its own
// connection. Cold, they read ~2,600 pages; on the app's thread that froze it for seconds on a busy
// disk, and the first list after every restart worked them all out at once. The first ask answers
// at once with none, the worker's figures are the ones worked out in place, and the app's thread
// keeps going while it works.
test('the routines\' figures come from a worker, never the app\'s thread', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-rcw-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openDb(path.join(dir, 'db.sqlite'));
  importSeed(db, seed);
  const ids = history(db, { routines: 40, runs: 1000 });
  const rc = createRoutineCost(db, { log: quiet });
  t.after(() => rc.close());
  // Checked by what this thread reads, not by how long it is held: worked out in place the figures
  // take 30-45 ms here, and starting a worker on a busy machine can take longer than that, so no
  // time limit tells the two apart.
  const reads = historyReads(t, db);
  assert.equal(rc.get(ids[0]), undefined, 'no figures until the first are in');
  await rc.refreshing;
  assert.deepEqual(reads.splice(0), [], "the app's thread read none of the run history");
  // The same figures as worked out in place, which does read it here.
  const here = routineCostFigures(db);
  assert.ok(reads.length > 0, 'a read on this thread is seen');
  assert.deepEqual([...rc.map].sort(), [...here.map].sort());
  assert.deepEqual([...rc.outcomes].sort(), [...here.outcomes].sort());
  assert.ok(rc.get(ids[0]).per_run > 0 && rc.get(ids[0]).week > 0);
});
