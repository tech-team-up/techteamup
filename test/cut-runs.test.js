// A Hermes /restart can cut a routine run part-way (mid-way through a listing edit, say). Hermes
// records "lost its durable fire claim ownership", the app files the run task as Failed, and nothing
// would carry it on until the routine's next run, perhaps many hours later. A run a restart cut off now gets one carry-on turn in its own run task, from its session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, until } from './helpers.js';
import { syncRunTasks, cutRunTasks } from '../src/runtasks.js';

const NOW = Date.now() / 1000;
const CUT = "RuntimeError: Cron job 'Harbour Coffee promotion (SC-2)' lost its durable fire claim ownership";

function fixture(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { db } = ctx;
  db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, schedule) VALUES ('Harbour Coffee promotion', 'de4bf8549d7e', 1, '0 8,14 * * *')").run();
  const routineId = db.prepare("SELECT id FROM task_types WHERE cron_job_id = 'de4bf8549d7e'").get().id;
  const sys = db.prepare("SELECT t.id FROM tags t WHERE t.kind = 'brand' ORDER BY t.id LIMIT 1").get();
  db.prepare('INSERT INTO type_tags (type_id, tag_id, pos) VALUES (?, ?, 0)').run(routineId, sys.id);
  const run = (sid, o = {}) => db.prepare(`INSERT INTO runs (session_id, agent, source, title, root_id, job_id, started_at, ended_at, last_active, msgs, state, cost, tokens)
    VALUES (?, ?, 'cron', '', ?, 'de4bf8549d7e', ?, ?, ?, 40, 'failed', 1, 0)`).run(sid, o.agent || 'main', sid, o.started ?? NOW - 3000, o.ended ?? NOW - 300, o.ended ?? NOW - 300);
  const outcome = (sid, o = {}) => db.prepare("INSERT INTO routine_outcomes (job_key, agent, at, kind, status, response, trigger, error, prompt_chars, session_id) VALUES ('de4bf8549d7e', ?, ?, 'failed', 'error', '', '', ?, 0, ?)")
    .run(o.agent || 'main', o.at ?? NOW - 300, o.error ?? CUT, sid);
  return { ...ctx, run, outcome };
}

const runTask = (db, sid) => db.prepare('SELECT * FROM tasks WHERE run_session = ?').get(sid);

test('a routine run a restart cut off carries on once, in its own run task, forked from its session', async (t) => {
  const { db, adapter, tasks, run, outcome } = fixture(t);
  run('local-gsk-cut');
  outcome('local-gsk-cut');
  syncRunTasks(db);
  assert.equal(runTask(db, 'local-gsk-cut').run_kind, 'failed');
  assert.equal(cutRunTasks(db).length, 1);
  const before = adapter.runs.length;
  assert.equal(await tasks.carryOnCutRuns(), 1);
  await until(() => adapter.runs.length === before + 1);
  const r = adapter.runs.at(-1);
  const task = runTask(db, 'local-gsk-cut');
  assert.equal(r.sessionId, task.session_id, 'the run task has its own session');
  assert.match(r.input, /was cut off before it finished/);
  assert.match(r.input, /never redo or resend finished work/);
  assert.equal(task.status, 'working');
  assert.ok(task.run_carried_at, 'marked carried');
  // Never twice: the next sync passes find nothing to carry on.
  syncRunTasks(db);
  assert.equal(cutRunTasks(db).length, 0);
  assert.equal(await tasks.carryOnCutRuns(), 0);
  assert.equal(adapter.runs.length, before + 1);
});

test('a routine run the agent ended itself carries on too, and nothing says a restart did it', async (t) => {
  const { db, adapter, tasks, run, outcome } = fixture(t);
  run('local-self-ended');
  outcome('local-self-ended', { error: 'RuntimeError: interrupted_by_system(session_turn_lease_lost)' });
  syncRunTasks(db);
  assert.equal(await tasks.carryOnCutRuns(), 1);
  await until(() => adapter.runs.length === 1);
  assert.equal(runTask(db, 'local-self-ended').summary, 'Carrying on: this run was cut off before it finished');
  assert.doesNotMatch(adapter.runs[0].input, /restart/);
});

test('ordinary failures, old runs, other agents and runs a newer run already followed are left alone', async (t) => {
  const { db, tasks, run, outcome } = fixture(t);
  // A real failure (not a restart): the owner sees it as Failed, as before.
  run('local-real-fail', { started: NOW - 9000, ended: NOW - 8500 });
  outcome('local-real-fail', { at: NOW - 8500, error: 'Script exited with code 1' });
  // Another agent's run: it cannot be forked here.
  run('local-ash-cut', { agent: 'ash', started: NOW - 8000, ended: NOW - 7900 });
  outcome('local-ash-cut', { agent: 'ash', at: NOW - 7900 });
  syncRunTasks(db);
  assert.equal(cutRunTasks(db).length, 0);
  // Cut, but older than the window (an app restart must not wake a backlog).
  run('local-old-cut', { started: NOW - 30 * 3600, ended: NOW - 29 * 3600 });
  outcome('local-old-cut', { at: NOW - 29 * 3600 });
  syncRunTasks(db);
  db.prepare('UPDATE tasks SET updated_at = ? WHERE run_session = ?').run((NOW - 29 * 3600) * 1000, 'local-old-cut');
  assert.equal(cutRunTasks(db).length, 0);
  assert.equal(await tasks.carryOnCutRuns(), 0);
});

test('a cut run whose routine has already run again is not carried on (the newer run picks it up)', async (t) => {
  const { db, run, outcome } = fixture(t);
  run('local-cut-then-rerun', { started: NOW - 4000, ended: NOW - 3500 });
  outcome('local-cut-then-rerun', { at: NOW - 3500 });
  syncRunTasks(db);
  assert.equal(cutRunTasks(db).length, 1);
  db.prepare("INSERT INTO runs (session_id, agent, source, title, root_id, job_id, started_at, ended_at, last_active, msgs, state, cost, tokens) VALUES ('local-rerun', 'main', 'cron', '', 'local-rerun', 'de4bf8549d7e', ?, NULL, ?, 5, 'running', 0, 0)").run(NOW - 200, NOW - 10);
  syncRunTasks(db);
  assert.ok(runTask(db, 'local-rerun'), 'the newer run has its own task');
  assert.equal(cutRunTasks(db).length, 0);
});
