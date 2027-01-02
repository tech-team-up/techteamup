// The app could freeze for over a second with its only thread in pread64 of the database.
// The background passes (the snooze, delay and hold wakers each minute, the review sweep, worker
// discovery every 20 s, the cron checks, the run-task and usage syncs, the routines' week) found
// their few rows by reading whole tables: about 35,000 pages a pass on the live data. The 20 MB tasks
// table is bigger than SQLite's own cache, so each pass flushed the cache and read everything again
// from the host; whenever the host had evicted those pages the thread waited on a busy disk.
//
// This runs the app's real passes on a database with a large closed history (old done tasks, ended
// runs, attributed sessions) and a little live work, empties SQLite's cache before each pass, and
// counts the pages each statement reads from the file (the process's own read counter, Linux only).
// What a pass reads has to follow the live work it looks for, never the history behind it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDb, importSeed } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { createReview, findDue, lastMoved } from '../src/stale.js';
import { cronJobState, createWorkers } from '../src/workers.js';
import { createCronSync } from '../src/cronsync.js';
import { closeOwnerWorkers, resolveOwnersSoon, setupRuns, createRoutineCost } from '../src/runs.js';
import { setupRunTasks, syncRunTasks, cutRunTasks } from '../src/runtasks.js';
import { setupTokenUse, createTokenUse } from '../src/tokens.js';
import { taskFiles } from '../src/server.js';
import { fakeAgent, quiet, seed } from './helpers.js';

const LINUX = fs.existsSync('/proc/self/io');
// A pass that reads more than this many pages for one statement is reading history: on the history
// below the old passes read 1,000-6,000 pages each, the live work they look for fits in a few.
const MAX_PAGES = 100;
const DAY = 86400;
const JOBS = 120;

function history(db, nowMs) {
  const nowSec = nowMs / 1000;
  const brand = db.prepare('SELECT id FROM brands ORDER BY id LIMIT 1').get().id;
  const wide = 'x'.repeat(2500);
  const task = db.prepare(`INSERT INTO tasks (ref, brand_id, title, brief, summary, status, session_id, created_at, updated_at, run_key, run_kind, run_session, task_type_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const type = db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, schedule) VALUES (?, ?, 1, '*/5 * * * *')");
  const cron = db.prepare('INSERT INTO cron_runs (session_id, cron_job_id, started_at, ended_at, last_active, title, message_count, final_text, checked, files_json) VALUES (?, ?, ?, ?, ?, ?, 4, ?, 1, ?)');
  const run = db.prepare(`INSERT INTO runs (session_id, agent, source, title, root_id, job_id, started_at, ended_at, last_active, msgs, state, owner_kind, owner_id, owner_key, tokens, cost)
    VALUES (?, 'main', 'cron', ?, ?, ?, ?, ?, ?, 6, 'completed', 'routine', ?, ?, 100, 0.01)`);
  const outcome = db.prepare("INSERT INTO routine_outcomes (job_key, agent, at, kind, session_id, task_synced) VALUES (?, 'main', ?, 'quiet', ?, 1)");
  const day = db.prepare("INSERT INTO usage_days (day, session_id, provider, account, tokens, cost) VALUES (?, ?, 'anthropic', 'a', 100, 0.01)");
  const sess = db.prepare("INSERT INTO token_sessions (id, source, title, started_at, ended_at, category, task_id, type_id, resolved_at) VALUES (?, 'cron', ?, ?, ?, 'routine', NULL, ?, ?)");
  const ymd = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);
  db.transaction(() => {
    const types = [];
    for (let j = 0; j < JOBS; j++) types.push(Number(type.run(`Routine ${j}`, `job${j}`).lastInsertRowid));
    // History: 6,000 done tasks a month old, half of them routine run tasks; runs, cron runs, daily
    // use and token sessions from 8-40 days ago, every one finished, checked and attributed.
    for (let i = 0; i < 6000; i++) {
      const at = nowMs - (30 + (i % 10)) * DAY * 1000;
      const isRun = i % 2 === 0;
      task.run(`H-${i}`, brand, `Old ${i}`, wide, wide, 'done', `old_${i}`, at, at, isRun ? `old:${i}` : null, isRun ? 'reported' : null, isRun ? `old_${i}` : null, isRun ? types[i % JOBS] : null);
    }
    for (let i = 0; i < 15000; i++) {
      const j = i % JOBS;
      const at = nowSec - 8 * DAY - i * 150; // 8-34 days ago, one every 2.5 minutes
      const sid = `old_run_${i}`;
      cron.run(sid, `job${j}`, at, at + 60, at + 60, 'Old run', 'y'.repeat(600), '[]');
      run.run(sid, 'Old run', sid, `job${j}`, at, at + 60, at + 60, types[j], `routine:${types[j]}`);
      outcome.run(`job${j}`, at + 60, sid);
      day.run(ymd(at), sid);
      sess.run(sid, 'Old run', at, at + 60, types[j], nowMs - 9 * DAY * 1000);
    }
    // Another agent's runs: owned by nothing here, and looked at again on every owners pass.
    const other = db.prepare(`INSERT INTO runs (session_id, agent, source, title, root_id, started_at, ended_at, last_active, msgs, state, owner_kind, owner_key, tokens, cost)
      VALUES (?, 'ash', 'telegram', ?, ?, ?, ?, ?, 4, 'completed', 'none', 'none:ash:telegram', 10, 0.01)`);
    for (let i = 0; i < 8000; i++) {
      const at = nowSec - 9 * DAY - i * 120;
      other.run(`ash:old_${i}`, `Old chat ${i} ${wide.slice(0, 300)}`, `ash:old_${i}`, at, at + 60, at + 60);
    }
    // Each old task's delivered notes, finished helpers, ended turns (wide inputs) and uploads.
    const note = db.prepare('INSERT INTO notes (task_id, source, text, created_at, delivered_at) VALUES (?, ?, ?, ?, ?)');
    const wk = db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, ended_at, created_at, settled_at) VALUES (?, 1, ?, ?, 'Helper', 'finished', ?, ?, ?, ?)");
    const turn = db.prepare("INSERT INTO task_runs (run_id, task_id, kind, input, status, created_at, ended_at) VALUES (?, ?, 'message', ?, 'completed', ?, ?)");
    const up = db.prepare("INSERT INTO files (id, source, path, name, kind, task_id, created_at) VALUES (?, 'upload', ?, 'a.png', 'image', ?, ?)");
    const old = db.prepare("SELECT id, created_at FROM tasks WHERE ref LIKE 'H-%'").all();
    for (const o of old) {
      note.run(o.id, 'routine', wide, o.created_at, o.created_at + 1);
      wk.run(o.id, 'hermes_subagent', `old_helper_${o.id}`, o.created_at, o.created_at + 1, o.created_at, o.created_at + 1);
      turn.run(`old_turn_${o.id}`, o.id, wide, o.created_at, o.created_at + 1);
      up.run(`f${o.id}`, `/up/${o.id}.png`, o.id, o.created_at);
    }
    // One busy open task with a long history of turns.
    // Live work: a few open, snoozed, paused and recent tasks; this week's routine runs, each with
    // its outcome; two cron runs still going.
    for (let i = 0; i < 12; i++) task.run(`L-${i}`, brand, `Live ${i}`, 'brief', '', i % 3 ? 'working' : 'needs_you', `live_${i}`, nowMs - 3600_000, nowMs - 3600_000, null, null, null, null);
    db.prepare("UPDATE tasks SET snoozed_until = ? WHERE ref = 'L-0'").run(nowMs + 3600_000);
    db.prepare("UPDATE tasks SET paused_at = ?, paused_until = ? WHERE ref = 'L-1'").run(nowMs - 60_000, nowMs + 3600_000);
    db.prepare("UPDATE tasks SET paused_at = ?, hold_check_at = ? WHERE ref = 'L-2'").run(nowMs - 60_000, nowMs + 86400_000);
    for (let i = 0; i < 60; i++) {
      const j = i % JOBS;
      const at = nowSec - 3600 - i * 600;
      const sid = `new_run_${i}`;
      cron.run(sid, `job${j}`, at, at + 60, at + 60, 'Run', 'done', '[]');
      run.run(sid, 'Run', sid, `job${j}`, at, at + 60, at + 60, types[j], `routine:${types[j]}`);
      outcome.run(`job${j}`, at + 60, sid);
      day.run(ymd(at), sid);
      sess.run(sid, 'Run', at, at + 60, types[j], nowMs - 60_000);
    }
    const busy = db.prepare("SELECT id FROM tasks WHERE ref = 'L-3'").get().id;
    for (let i = 0; i < 400; i++) turn.run(`busy_turn_${i}`, busy, wide, nowMs - (400 - i) * 60_000, nowMs - (400 - i) * 60_000 + 30_000);
    note.run(busy, 'routine', 'a finding', nowMs - 60_000, null);
    for (let i = 0; i < 2; i++) db.prepare('INSERT INTO cron_runs (session_id, cron_job_id, started_at, last_active, checked) VALUES (?, ?, ?, ?, 0)').run(`going_${i}`, `job${i}`, nowSec - 60, nowSec - 30);
  })();
}

// Pages read from the database file per statement while fn runs, with SQLite's cache emptied first.
async function pagesRead(db, fn) {
  const io = () => Number(/rchar: ([0-9]+)/.exec(fs.readFileSync('/proc/self/io', 'utf8'))[1]);
  const proto = Object.getPrototypeOf(new Database(':memory:').prepare('SELECT 1'));
  const orig = { get: proto.get, all: proto.all, run: proto.run, iterate: proto.iterate };
  const by = new Map();
  let depth = 0;
  const note = (sql, bytes) => by.set(sql, (by.get(sql) || 0) + bytes);
  for (const k of ['get', 'all', 'run']) {
    proto[k] = function (...a) {
      if (depth) return orig[k].apply(this, a);
      depth++;
      const r0 = io();
      try {
        return orig[k].apply(this, a);
      } finally {
        note(this.source, io() - r0);
        depth--;
      }
    };
  }
  proto.iterate = function* (...a) {
    const r0 = io();
    try {
      yield* orig.iterate.apply(this, a);
    } finally {
      note(this.source, io() - r0);
    }
  };
  const origExec = Database.prototype.exec;
  Database.prototype.exec = function (sql) {
    if (depth) return origExec.call(this, sql);
    depth++;
    const r0 = io();
    try {
      return origExec.call(this, sql);
    } finally {
      note(`exec: ${sql}`, io() - r0);
      depth--;
    }
  };
  // Shrinking the cache drops every page it holds; then it is big again for the pass.
  db.pragma('cache_size = 0');
  db.pragma('cache_size = -200000');
  try {
    await fn();
  } finally {
    Object.assign(proto, orig);
    Database.prototype.exec = origExec;
  }
  return [...by].map(([sql, bytes]) => ({ sql: sql.replace(/\s+/g, ' ').trim(), pages: Math.round(bytes / 4096) }));
}

test('the background passes read pages for the live work, not the whole history', { skip: !LINUX && 'needs /proc/self/io' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-bgreads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'db.sqlite');
  const db = openDb(file);
  importSeed(db, seed);
  setupRuns(db);
  setupRunTasks(db);
  setupTokenUse(db);
  const nowMs = Date.now();
  history(db, nowMs);
  // Everything in the main file, as on a long-running host (the reads then come from the db itself).
  db.pragma('wal_checkpoint(TRUNCATE)');

  const adapter = { ...fakeAgent(), children: async () => [], jobs: async () => [], jobRuns: async () => ({ data: [], has_more: false }), jobOfSession: () => null };
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 60_000 });
  t.after(() => tasks.stop());
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent' });
  const tokenUse = createTokenUse({ db, log: quiet, now: () => nowMs, read: async (cmd) => (cmd.startsWith('calls') ? { calls: [], max_id: 0 } : { sessions: {} }) });
  const cron = createCronSync({ db, adapter, log: quiet });
  const cost = createRoutineCost(db, { log: quiet });

  const passes = {
    'wake snoozes, delays and holds (every minute)': async () => {
      tasks.wakeSnoozed();
      await tasks.wakePaused();
      await tasks.wakeHolds();
    },
    'review sweep (open tasks due a review)': async () => {
      findDue(db);
      await createReview({ db, tasks, log: quiet }).sweep();
    },
    'notes held for tasks (every minute)': () => tasks.flushNotes(),
    'each open task: when it last moved (review sweep)': () => {
      for (const { id } of db.prepare("SELECT id FROM tasks WHERE ref LIKE 'L-%'").all()) lastMoved(db, id);
    },
    'workers pass (every 20 s): reopen, settle': () => workers.tick(),
    'each open task\'s running turn (lists, sweeps)': () => {
      for (const { id } of db.prepare("SELECT id FROM tasks WHERE ref LIKE 'L-%'").all()) tasks.activeRun(id);
    },
    'a card\'s strip: its uploads': async () => {
      for (const { id } of db.prepare("SELECT id FROM tasks WHERE ref LIKE 'L-%'").all()) await taskFiles({ db, adapter, workers }, { id, session_id: null });
    },
    'worker discovery (every 20 s)': () => workers.discover(),
    'scheduled checks: each job\'s run going now': () => {
      for (let j = 0; j < JOBS; j++) cronJobState(db, `job${j}`);
    },
    'run tasks from routine runs, restart-cut runs': () => {
      syncRunTasks(db, { nowSec: nowMs / 1000 });
      cutRunTasks(db, nowMs);
    },
    'usage sync: sessions to attribute and to title': () => tokenUse.syncOnce(),
    'cron sync: runs to check and to scan for files': () => cron.syncAll(),
    // The runs' owners: worked out in a worker; the app's thread writes only what changes.
    'runs sync: each run\'s owner': () => resolveOwnersSoon(db, { sinceSec: nowMs / 1000 - 8 * DAY }),
    // On the app's own file the routines' figures are worked out in a worker: no statement of the
    // app's thread reads for them.
    'routines\' week of use and cost per run': async () => {
      assert.equal(cost.get(1), undefined, 'none until the first figures are in');
      await cost.refreshing;
    },
  };
  t.after(() => cost.close());
  t.after(() => closeOwnerWorkers());
  // A restart: opening the database and starting the task service, as the app does each
  // start, after an earlier start that already saw this history. Its start-up statements read only
  // the rows they change, not every task, run, file, helper or answer.
  const restart = async () => {
    const again = openDb(file);
    const svc = createTaskService({ db: again, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 60_000 });
    await svc.voiceSweep(() => null, () => '');
    svc.stop();
    again.close();
  };
  await restart();
  passes['a restart: opening the database, starting the task service'] = restart;
  const over = [];
  for (const [name, fn] of Object.entries(passes)) {
    for (const s of await pagesRead(db, fn)) if (s.pages > MAX_PAGES) over.push(`${name}: ${s.pages} pages for ${s.sql.slice(0, 150)}`);
  }
  assert.deepEqual(over, [], `background statements reading the history, not the live work:\n${over.join('\n')}`);
  assert.ok(cost.map.size > 0 && cost.outcomes.size > 0, 'the worker sent the routines\' figures');

  // The run-task sync looks at each ended run once: a second pass reads none of them again.
  const second = await pagesRead(db, () => syncRunTasks(db, { nowSec: nowMs / 1000 }));
  const ended = second.find((s) => /c\.final_text FROM runs r/.test(s.sql));
  assert.ok(ended && ended.pages <= 2, `the second pass re-read the ended runs: ${ended?.pages} pages`);

  // Same results as before the change: the wakers found nothing due, the sweep the open tasks only.
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tasks WHERE snoozed_until IS NOT NULL").get().n, 1);
  assert.equal(cronJobState(db, 'job0').state, 'running');
  assert.equal(cronJobState(db, 'job5').state, 'scheduled'); // one empty job list, as above, removes nothing
});
