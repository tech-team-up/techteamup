import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, importSeed, openDb } from '../src/db.js';
import { writeRoutineLimit } from '../src/slots.js';
import { createTaskService } from '../src/tasks.js';
import { createWorkers } from '../src/workers.js';
import { fakeAgent, quiet, seed, settling, tick, until } from './helpers.js';

// A status review left a task Working because its own two-hourly job carries it, and the app then put
// "Nothing is running on this. Carry on, or close it?" to the owner. The job had started its run and that
// run was waiting in line for a run slot. The workers' poll reads such a run as not running (it is only
// scheduled), the end-of-turn check read it as not scheduled (it has an open run), so neither counted it.

const MIN = 60_000;
const CARD = 'Nothing is running on this. Carry on, or close it?';

// One turn on a Working task whose only work is one attached job, wired as the server wires it (one
// line, one workers' poll). The turn updates the summary only and ends; what follows is what is tested.
// kind: 'review' (the app's own status review) or 'message' (the owner's words).
// job: the fields of its row (null = the cron sync has not read it in yet). run: 'line' = its run waits
// in line, 'going' = its run has its slot, null = between runs. attached: how long ago it was attached.
async function turn(t, kind, { job = {}, run = null, attached = 12 * 24 * 60 * MIN, attach = true } = {}) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = fakeAgent();
  let workers = null;
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn: true, workersRunning: async (id) => workers.running(id).length > 0 }));
  t.after(() => tasks.stop());
  workers = createWorkers({ db, adapter, log: quiet, cronWaiting: (id) => tasks.slots.routineWaiting(id) });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Secure every login', brief: 'b', start: false });
  const task = getTask(db, 'SYS-1');
  const long = Date.now() - 5 * 60 * MIN;
  db.prepare("INSERT INTO task_runs (run_id, task_id, kind, status, created_at, ended_at) VALUES ('r0', ?, 'start', 'completed', ?, ?)").run(task.id, long, long);
  db.prepare('UPDATE tasks SET session_id = ?, updated_at = ? WHERE id = ?').run('api_1', long, task.id);
  if (kind === 'review') await tasks.review('SYS-1');
  else await tasks.message('SYS-1', 'How is it going?');
  await until(() => adapter.runs.length === 1);
  if (job) {
    const j = { enabled: 1, last_status: 'ok', last_error: null, next_run_at: new Date(Date.now() + 77 * MIN).toISOString(), ...job };
    db.prepare("INSERT INTO task_types (name, cron_job_id, schedule, enabled, last_status, last_error, next_run_at) VALUES ('Login backlog', 'job1', '41 3-21/2 * * *', ?, ?, ?, ?)").run(j.enabled, j.last_status, j.last_error, j.next_run_at);
  }
  if (run) {
    const s = Date.now() / 1000 - 42 * 60;
    db.prepare("INSERT INTO cron_runs (session_id, cron_job_id, started_at, last_active) VALUES ('cron_job1_1', 'job1', ?, ?)").run(s, s);
  }
  if (run === 'line') {
    writeRoutineLimit(db, 1);
    const ask = (n) => tasks.slots.routineAsk({ sessionId: `cron_job${n}_1`, jobId: `job${n}`, typeId: null, title: `Routine ${n}`, href: '/runs' }).wait;
    await ask(2); // another routine has the one slot for routine runs
    ask(1).catch(() => {});
    await tick(5);
    assert.equal(tasks.slots.routineWaiting('job1'), true, 'its run waits in line');
  }
  if (attach) {
    workers.attach('SYS-1', { kind: 'cron_job', id: 'job1', title: 'Backlog, 15 every 2 hours' });
    db.prepare('UPDATE workers SET created_at = ?, started_at = ?').run(Date.now() - attached, Date.now() - attached);
    await workers.refresh(task.id);
  }
  tasks.estimates.record(getTask(db, 'SYS-1'), { minutes: 600 }); // given, so no turn is spent asking for one
  tasks.update('SYS-1', { summary: 'Checked: the backlog job is carrying it (105 of 280 runs)', notify: false });
  const id = db.prepare("SELECT run_id FROM task_runs WHERE status = 'running'").get().run_id;
  adapter.status[id] = { status: 'completed' };
  await until(() => db.prepare('SELECT status FROM task_runs WHERE run_id = ?').get(id).status === 'completed');
  await tick(80);
  return { db, tasks, extra: adapter.runs.length - 1 + db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE turn_pending IS NOT NULL AND turn_pending != ''").get().n, now: () => getTask(db, 'SYS-1') };
}

test('its job has started and waits in line for a run slot: the review leaves the task Working, no card', async (t) => {
  const { db, now } = await turn(t, 'review', { run: 'line' });
  assert.equal(db.prepare('SELECT status FROM workers').get().status, 'scheduled', 'shown as Scheduled while its run waits in line');
  assert.equal(now().status, 'working');
  assert.equal(now().needs, '');
});

test('its job has started and waits in line: a reply gets no "nothing running" turn either', async (t) => {
  const { extra, now } = await turn(t, 'message', { run: 'line' });
  assert.equal(extra, 0);
  assert.equal(now().status, 'working');
});

test('a one-off job waiting in line has no next run, and still carries the task', async (t) => {
  const { now } = await turn(t, 'review', { run: 'line', job: { next_run_at: null } });
  assert.equal(now().status, 'working');
});

for (const [name, opts] of [
  ['between runs', {}],
  ['with a run going', { run: 'going' }],
  ['due this minute, its run not read in yet', { job: { next_run_at: new Date(Date.now() - 20_000).toISOString() } }],
  ['made and attached moments ago, not read in yet', { job: null, attached: 9000 }],
  ['whose last run was cut by a restart', { job: { last_status: 'error', last_error: "RuntimeError: Cron job 'Login backlog' was stopped: cron fire ownership was lost" } }],
]) {
  test(`a job ${name} carries the task: no card`, async (t) => {
    const { now } = await turn(t, 'review', opts);
    assert.equal(now().status, 'working');
  });
}

for (const [name, opts, why] of [
  ['nothing attached', { attach: false }, /with nothing running\.$/m],
  ['its job switched off', { job: { enabled: 0 } }, /with nothing running\.$/m],
  ['its job finished', { job: { enabled: 0, last_status: 'removed', next_run_at: null } }, /with nothing running\.$/m],
  ['its job long overdue', { job: { next_run_at: new Date(Date.now() - 60 * MIN).toISOString() } }, /with nothing running\.$/m],
  ['a job id nothing was ever made under', { job: null, attached: 60 * MIN }, /with nothing running\.$/m],
  ['its job failing', { job: { last_status: 'error', last_error: 'the script stopped with an error' } }, /Its scheduled job "Backlog, 15 every 2 hours" failed its last run\./],
]) {
  test(`${name}: the review still puts the card up`, async (t) => {
    const { now } = await turn(t, 'review', opts);
    assert.equal(now().status, 'needs_you');
    assert.equal(now().needs, CARD);
    assert.match(now().context, why);
  });
}

test('a send for review goes straight through while the job only waits in line, as between runs', async (t) => {
  const { tasks, now } = await turn(t, 'review', { run: 'line' });
  const r = tasks.update('SYS-1', { status: 'review', summary: 's', result: 'Delivered', purpose: 'Wanted it; now have it', next_step: 'nothing' });
  assert.equal(r.review_held, undefined);
  assert.equal(now().status, 'review');
});
