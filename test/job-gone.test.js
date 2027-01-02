import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCronSync } from '../src/cronsync.js';
import { createRunSync } from '../src/runs.js';
import { createWorkers } from '../src/workers.js';
import { workerCard } from '../src/views.js';
import { getTask } from '../src/db.js';
import { GONE_MS, MANY_GONE_MS } from '../src/jobgone.js';
import { setup, quiet, until } from './helpers.js';

// The agent's job list can come back short for a few minutes (rewritten, put back from a copy, emptied by
// mistake). One short list used to tell every task with a check on it that the check had finished.

const DAY = 86400_000;
const inDays = (n) => new Date(Date.now() + n * DAY).toISOString();
const once = (id, more = {}) => ({ id, name: `Job ${id}`, enabled: true, state: 'scheduled', schedule_display: 'once at a date', repeat: { times: 1 }, next_run_at: inDays(5), ...more });
const daily = (id, more = {}) => ({ id, name: `Job ${id}`, enabled: true, state: 'scheduled', schedule_display: '0 9 * * *', next_run_at: inDays(1), last_run_at: inDays(-1), last_status: 'ok', ...more });

async function fixture(t, list) {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  db.prepare('UPDATE task_types SET cron_job_id = NULL').run(); // only this test's jobs
  const state = { jobs: list, at: Date.now(), errors: [], reads: 0 };
  adapter.jobs = async () => { state.reads++; return state.jobs.map((j) => ({ ...j })); };
  adapter.jobRuns = async () => ({ data: [], has_more: false });
  adapter.session = async (id) => ({ id });
  adapter.children = async () => [];
  adapter.recentMessages = async () => [];
  const log = { log() {}, error: (m) => state.errors.push(m) };
  const sync = createCronSync({ db, adapter, log, now: () => state.at });
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent', onSettle: (id, info) => tasks.resumeForWorkers(id, info) });
  await sync.syncAll();
  const watch = async (id) => {
    const { ref } = await tasks.create({ brand: 'SYS', project: 'Servers', title: `Task for ${id}`, brief: 'b', start: false });
    tasks.update(ref, { status: 'working', summary: 'Booked', notify: false });
    db.prepare('UPDATE tasks SET session_id = ? WHERE ref = ?').run(`sess_${ref}`, ref);
    workers.attach(ref, { kind: 'cron_job', id, title: `Check ${id}` });
    await workers.refresh(getTask(db, ref).id);
    return ref;
  };
  // A read of the list this long after the last, then the workers' own pass.
  const read = async (ms = 60_000) => {
    state.at += ms;
    await sync.syncAll();
    for (const r of db.prepare('SELECT id FROM tasks').all()) await workers.refresh(r.id);
  };
  const row = (id) => db.prepare('SELECT enabled, last_status, next_run_at, job_missing_since FROM task_types WHERE cron_job_id = ?').get(id);
  return { db, adapter, tasks, sync, workers, state, watch, read, row };
}

test('a job list that loses most of its jobs at once ends no check and wakes no task, and is logged once', async (t) => {
  const all = Array.from({ length: 40 }, (_, i) => (i % 2 ? daily(`j${i}`) : once(`j${i}`)));
  const f = await fixture(t, all);
  const refs = [await f.watch('j0'), await f.watch('j1'), await f.watch('j2')];
  f.state.jobs = all.slice(35);
  for (let i = 0; i < 10; i++) await f.read(); // ten minutes of it
  await f.sync.quickCheck();
  assert.equal(await f.sync.quickCheck(), false, 'the quick check does not do a full read each time while it lasts');
  for (const ref of refs) {
    assert.equal(f.workers.get(ref, 1).status, 'scheduled');
    assert.equal(await f.workers.pending(getTask(f.db, ref)), null);
  }
  assert.equal(f.row('j0').next_run_at, all[0].next_run_at, 'its date is kept');
  assert.equal(f.state.errors.length, 1);
  assert.match(f.state.errors[0], /35 of 40 are missing/);
  f.state.jobs = all;
  await f.read();
  assert.equal(f.row('j0').job_missing_since, null);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM task_types WHERE last_status = 'removed'").get().n, 0);
  assert.equal(f.adapter.runs.length, 0);
  // An empty list is no different, and one that stays short for good is believed in the end.
  f.state.jobs = [];
  for (let i = 0; i < 5; i++) await f.read();
  assert.equal(f.row('j1').enabled, 1);
  await f.read(MANY_GONE_MS);
  assert.equal(f.row('j1').last_status, 'removed');
});

test('one job missing from a read or two is not removed; one that stays missing is, and its task hears it never ran', async (t) => {
  const all = [once('aa'), ...Array.from({ length: 9 }, (_, i) => daily(`d${i}`))];
  const f = await fixture(t, all);
  const ref = await f.watch('aa');
  f.state.jobs = all.slice(1);
  await f.read();
  await f.read();
  assert.equal(f.workers.get(ref, 1).status, 'scheduled');
  f.state.jobs = all;
  await f.read();
  f.state.jobs = all.slice(1);
  await f.read();
  await f.read(GONE_MS);
  assert.equal(f.workers.get(ref, 1).status, 'scheduled', 'the reads before it came back do not count');
  await f.read();
  assert.equal(f.row('aa').last_status, 'removed');
  const w = f.workers.get(ref, 1);
  assert.equal(w.status, 'finished');
  assert.match(w.note, /^Removed: taken off the schedule before its run on .+, so it never ran$/);
  const card = workerCard(ref, w);
  assert.match(card, />Removed</);
  assert.doesNotMatch(card, />Finished</);
  await f.workers.settle();
  await until(() => f.adapter.runs.length === 1);
  const said = f.adapter.runs[0].input;
  assert.match(said, /ended and nothing else is running for it: SYS-1\/1 "Check aa" was removed without running \(Removed: /);
  assert.match(said, /never do a dated step early/);
  assert.doesNotMatch(said.split('\n')[0].split(', carry on')[0], /finished|check what it produced/);
  assert.equal(f.state.errors.length, 0);
  // Put back: it is watching again, and the note goes.
  f.state.jobs = all;
  await f.read();
  assert.equal(f.workers.get(ref, 1).status, 'scheduled');
  assert.equal(f.workers.get(ref, 1).note, null);
});

test('the quick check keeps reading while a job is missing, so a real removal shows within minutes', async (t) => {
  const all = Array.from({ length: 10 }, (_, i) => daily(`d${i}`));
  const f = await fixture(t, all);
  await f.sync.quickCheck();
  f.state.jobs = all.slice(1);
  for (let i = 0; i < 5; i++) { f.state.at += 30_000; await f.sync.quickCheck(); }
  assert.equal(f.row('d0').last_status, 'removed');
  const before = f.state.reads;
  await f.sync.quickCheck();
  assert.equal(f.state.reads, before + 1, 'then it is a cheap look again');
});

test('a one-off that has had its run and left the list finishes at once, and its task is told finished', async (t) => {
  const all = [once('aa'), ...Array.from({ length: 9 }, (_, i) => daily(`d${i}`))];
  const f = await fixture(t, all);
  const ref = await f.watch('aa');
  const sec = Date.now() / 1000;
  f.db.prepare("UPDATE task_types SET next_run_at = ? WHERE cron_job_id = 'aa'").run(new Date(Date.now() - 120_000).toISOString());
  f.db.prepare('INSERT INTO cron_runs (session_id, cron_job_id, started_at, last_active, ended_at) VALUES (?, ?, ?, ?, ?)').run('run_aa', 'aa', sec - 100, sec, sec);
  f.state.jobs = all.slice(1);
  await f.read(1000);
  assert.equal(f.workers.get(ref, 1).status, 'finished');
  assert.equal(f.workers.get(ref, 1).note, null);
  await f.workers.settle();
  await until(() => f.adapter.runs.length === 1);
  assert.match(f.adapter.runs[0].input, /SYS-1\/1 "Check aa" finished\. Act on it now: check what it produced/);
});

test('a job with a single run on a cron line, its next time already worked out, ends once and not twice', async (t) => {
  const all = [once('aa', { schedule_display: '0 9 4 1 *' }), ...Array.from({ length: 9 }, (_, i) => daily(`d${i}`))];
  const f = await fixture(t, all);
  const ref = await f.watch('aa');
  f.db.prepare("UPDATE task_types SET next_run_at = ? WHERE cron_job_id = 'aa'").run(inDays(365));
  const sec = Date.now() / 1000 + 5;
  f.db.prepare('INSERT INTO cron_runs (session_id, cron_job_id, started_at, last_active, ended_at) VALUES (?, ?, ?, ?, ?)').run('run_aa', 'aa', sec, sec, sec);
  f.state.jobs = all.slice(1);
  await f.read();
  assert.equal(await f.workers.pending(getTask(f.db, ref)), null);
  await f.read();
  await f.read();
  assert.equal(f.workers.get(ref, 1).status, 'finished');
  assert.equal(f.workers.get(ref, 1).note, null);
});

test('a paused check reads Paused, not finished', async (t) => {
  const all = Array.from({ length: 10 }, (_, i) => daily(`d${i}`));
  const f = await fixture(t, all);
  const ref = await f.watch('d0');
  f.state.jobs = all.map((j) => (j.id === 'd0' ? { ...j, enabled: false, state: 'paused' } : j));
  await f.read();
  assert.match(workerCard(ref, f.workers.get(ref, 1)), />Paused</);
  await f.workers.settle();
  await until(() => f.adapter.runs.length === 1);
  assert.match(f.adapter.runs[0].input, /"Check d0" was paused \(Paused: /);
  f.state.jobs = all;
  await f.read();
  assert.equal(f.workers.get(ref, 1).note, null);
});

test('a wake decided before the check came back starts no turn', async (t) => {
  const all = [once('aa'), ...Array.from({ length: 9 }, (_, i) => daily(`d${i}`))];
  const f = await fixture(t, all);
  const ref = await f.watch('aa');
  f.state.jobs = all.slice(1);
  for (let i = 0; i < 4; i++) await f.read();
  const task = getTask(f.db, ref);
  const info = await f.workers.pending(task);
  assert.equal(info.kind, 'worker');
  f.state.jobs = all;
  await f.read();
  assert.equal(await f.tasks.resumeForWorkers(task.id, info), false);
  assert.equal(f.adapter.runs.length, 0);
  assert.equal(f.db.prepare('SELECT turn_pending FROM tasks WHERE id = ?').get(task.id).turn_pending, null);
});

test("another agent's short list is waited out in the same way", async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  const jobs = Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, name: `Team job ${i}`, enabled: true, schedule: '0 9 * * *', next_run_at: inDays(1), last_status: 'ok' }));
  const state = { at: Date.now(), ash: jobs };
  const errors = [];
  const sync = createRunSync({ db, read: async () => ({ agents: { ash: { ok: true, jobs: state.ash } } }), log: { log() {}, error: (m) => errors.push(m) }, now: () => state.at });
  await sync.syncAgentJobs();
  const gone = () => db.prepare("SELECT COUNT(*) n FROM task_types WHERE cron_job_id LIKE 'ash:%' AND last_status = 'removed'").get().n;
  state.ash = jobs.slice(11);
  for (let i = 0; i < 6; i++) { state.at += 60_000; await sync.syncAgentJobs(); }
  assert.equal(gone(), 0);
  assert.match(errors.join(), /11 of 12 are missing from the ash agent's job list/);
  state.ash = jobs.slice(1);
  for (let i = 0; i < 4; i++) { state.at += 60_000; await sync.syncAgentJobs(); }
  assert.equal(gone(), 1);
});
