import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkers, isDelivery, DELIVERY_GRACE_MS } from '../src/workers.js';
import { appNudge } from '../src/timeline.js';
import { getTask } from '../src/db.js';
import { names } from '../src/names.js';
import { setup, quiet, until, tick, settling, WAIT } from './helpers.js';

// A worker row as the app stores it (status and times set directly, so no log is needed).
function addWorker(db, ref, { n = 1, kind = 'hermes_subagent', id = `20261021_1600_${n}`, status = 'running', ended = null, title = 'Read the catalogue icons' } = {}) {
  const task = getTask(db, ref);
  db.prepare('INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, ended_at, created_at, now_line) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(task.id, n, kind, id, title, '', status, Date.now() - 30 * 60_000, ended, Date.now() - 30 * 60_000, 'x');
  return task;
}

const delivery = (atMs, id = 'deleg_3fd8e7b6') => ({
  role: 'user',
  display_kind: 'async_delegation_complete',
  content: `[ASYNC DELEGATION BATCH COMPLETE — ${id}]\nA background fan-out unit you dispatched earlier — 3 subagent(s) — has finished`,
  timestamp: atMs / 1000,
});

function withWorkers({ db, adapter, tasks }) {
  adapter.session = async (id) => ({ id });
  adapter.children = async () => [];
  adapter.recentMessages = async (sid) => (adapter.recent?.[sid] || []).slice().reverse();
  return createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent', onSettle: (taskId, info) => tasks.resumeForWorkers(taskId, info) });
}

test('a run that ends while helpers it started are still going gets no "nothing running" nudge', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Product range', brief: 'b' });
  addWorker(db, 'SC-1');
  tasks.estimates.record(getTask(db, 'SC-1'), { minutes: 30 }); // given, so only the nudge rule is tested here (the estimate ask: estimates.test.js)
  adapter.status.run_1 = { status: 'completed' };
  await until(() => db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_1'").get().status === 'completed');
  await tick(60);
  assert.equal(adapter.runs.length, 1, 'no nudge while a helper runs');
});

test('the server looks for just-started helpers before deciding nothing is running', async (t) => {
  const { db, adapter } = setup();
  const { createTaskService } = await import('../src/tasks.js');
  let looked = 0;
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, workersRunning: async () => ++looked > 0 });
  settling(tasks);
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b' });
  tasks.estimates.record(getTask(db, 'SC-1'), { minutes: 30 }); // given, so only the nudge rule is tested here (the estimate ask: estimates.test.js)
  adapter.status.run_1 = { status: 'completed' };
  await until(() => looked === 1);
  await tick(60);
  assert.equal(adapter.runs.length, 1);
});

test("delegate_task's own ids (sa-…, deleg_…) attach the real helper session, never a ghost row", async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const workers = withWorkers({ db, adapter, tasks });
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Product range', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Other', brief: 'b', start: false });
  const id = getTask(db, 'SC-1').id;
  workers.fromEvent(id, { event: 'subagent.start', subagent_id: 'sa-0-91dc1595', child_session_id: '20261021_160048_939374', delegation_id: 'deleg_3fd8e7b6', goal: 'Check the PDFs' });
  workers.fromEvent(id, { event: 'subagent.start', subagent_id: 'sa-1-8bff0a5b', child_session_id: '20261021_160048_8d7c7f', delegation_id: 'deleg_3fd8e7b6', goal: 'Read the icons' });
  await until(() => workers.list(id).length === 2);
  const one = workers.attach('SC-1', { kind: 'hermes_subagent', id: 'sa-0-91dc1595', title: 'Check the PDFs' });
  assert.equal(one.worker, 'SC-1/1');
  assert.equal(one.already, true);
  assert.equal(one.session, '20261021_160048_939374');
  assert.match(one.note, /matched to the helper's session 20261021_160048_939374/);
  const all = workers.attach('SC-1', { kind: 'hermes_subagent', id: 'deleg_3fd8e7b6', title: 'x' });
  assert.deepEqual(all.workers, ['SC-1/1', 'SC-1/2']);
  assert.equal(all.already, true);
  // Not seen yet, on a task with recent helpers: points at them instead of adding a row.
  const unseen = workers.attach('SC-1', { kind: 'hermes_subagent', id: 'sa-2-0000beef', title: 'x' });
  assert.equal(unseen.already, true);
  assert.match(unseen.note, /attached automatically/);
  // Not seen, no helpers: a clear error, still no row.
  assert.throws(() => workers.attach('SC-2', { kind: 'hermes_subagent', id: 'sa-0-0000beef', title: 'x' }), /delegate_task's own id/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM workers WHERE source_id LIKE 'sa-%' OR source_id LIKE 'deleg_%'").get().n, 0);
});

test('results Hermes leaves in the session wake the task once, even with no run going', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const workers = withWorkers({ db, adapter, tasks });
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Product range', brief: 'b' });
  addWorker(db, 'SC-1', { status: 'running' });
  tasks.estimates.record(getTask(db, 'SC-1'), { minutes: 30 }); // given, so only the nudge rule is tested here (the estimate ask: estimates.test.js)
  adapter.status.run_1 = { status: 'completed' };
  await until(() => db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_1'").get().status === 'completed');
  await tick(30);
  assert.equal(adapter.runs.length, 1, 'no nudge: a helper is running');
  // The helper ends; Hermes leaves its results in the task session (no turn of its own).
  const task = getTask(db, 'SC-1');
  db.prepare("UPDATE workers SET status = 'finished', ended_at = ? WHERE task_id = ?").run(Date.now() - 1000, task.id);
  adapter.recent = { [task.session_id]: [{ role: 'assistant', content: 'Started three helpers.', timestamp: (Date.now() - 60_000) / 1000 }, delivery(Date.now())] };
  assert.equal(await workers.settle(), 1);
  assert.equal(adapter.runs.length, 2);
  assert.match(adapter.runs[1].input, /^\[TechTeamUp\] Results from background helpers you started on SC-1 came back/);
  assert.equal(db.prepare("SELECT kind FROM task_runs WHERE run_id = 'run_2'").get().kind, 'results');
  // A second pass while that turn runs, and after it, starts nothing more for the same results.
  assert.equal(await workers.settle(), 0);
  tasks.update('SC-1', { status: 'needs_you', needs: 'Send the email' });
  adapter.status.run_2 = { status: 'completed' };
  await until(() => db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_2'").get().status === 'completed');
  await tick(30);
  assert.equal(await workers.settle(), 0);
  assert.equal(adapter.runs.length, 2);
});

test('results that arrive while a turn is going wake the task after it ends', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const workers = withWorkers({ db, adapter, tasks });
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Product range', brief: 'b' });
  const task = addWorker(db, 'SC-1', { status: 'finished', ended: Date.now() - 2000 });
  adapter.recent = { [task.session_id]: [delivery(Date.now() + 5)] };
  assert.equal(await workers.settle(), 0, 'not while the run is going');
  tasks.update('SC-1', { status: 'waiting', ...WAIT(), summary: 'waiting on Jordan' });
  adapter.status.run_1 = { status: 'completed' };
  await until(() => db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_1'").get().status === 'completed');
  assert.equal(await workers.settle(), 1);
  assert.match(adapter.runs[1].input, /Results from background helpers/);
});

test('a worker that ends with nothing else running wakes the task; a helper first waits for its results', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const workers = withWorkers({ db, adapter, tasks });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Build', brief: 'b', start: false });
  const task = addWorker(db, 'SYS-1', { kind: 'claude_code', id: 'abc', status: 'finished', ended: Date.now() - 60_000, title: 'Build the login page' });
  addWorker(db, 'SYS-1', { n: 2, status: 'finished', ended: Date.now() - 30_000, title: 'Check the copy' });
  adapter.recent = { [task.session_id]: [] };
  assert.equal(await workers.settle(), 0, 'the helper ended moments ago: its results may still be on the way');
  db.prepare('UPDATE workers SET ended_at = ? WHERE task_id = ? AND n = 2').run(Date.now() - DELIVERY_GRACE_MS - 1000, task.id);
  assert.equal(await workers.settle(), 1);
  assert.match(adapter.runs[0].input, /^\[TechTeamUp\] Workers on SYS-1 ended and nothing else is running for it: SYS-1\/1 "Build the login page" finished; SYS-1\/2 "Check the copy" finished\. Act on them now: check what they produced/);
  assert.equal(await workers.settle(), 0);
});

test('workers that ended during a turn, still running, or on a Done task wake nothing', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const workers = withWorkers({ db, adapter, tasks });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'A', brief: 'b' });
  addWorker(db, 'SYS-1', { kind: 'cron_job', id: '000000000001', status: 'finished', ended: Date.now() - 5000 });
  tasks.update('SYS-1', { status: 'waiting', ...WAIT(), summary: 's' });
  adapter.status.run_1 = { status: 'completed' };
  await until(() => db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_1'").get().status === 'completed');
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'B', brief: 'b', start: false });
  addWorker(db, 'SYS-2', { kind: 'codex', id: 'r1', status: 'finished', ended: Date.now() - 60_000 });
  addWorker(db, 'SYS-2', { n: 2, kind: 'codex', id: 'r2', status: 'running' });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'C', brief: 'b', start: false });
  addWorker(db, 'SYS-3', { kind: 'codex', id: 'r3', status: 'finished', ended: Date.now() - 60_000 });
  tasks.update('SYS-3', { status: 'done', result: 'ok', left_for_owner: 'nothing' });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'D', brief: 'b', start: false });
  addWorker(db, 'SYS-4', { kind: 'codex', id: 'r4', status: 'finished', ended: Date.now() - 5 * 3600_000 });
  const before = adapter.runs.length;
  assert.equal(await workers.settle(), 0);
  assert.equal(adapter.runs.length, before);
});

test('results notices are recognised; failure early-warnings are not results; the turns read plainly', () => {
  assert.equal(isDelivery(delivery(Date.now())), true);
  assert.equal(isDelivery({ role: 'user', content: '[ASYNC DELEGATION COMPLETE — deleg_1]\nA background subagent...' }), true);
  assert.equal(isDelivery({ role: 'user', display_kind: 'async_delegation_complete', content: '[ASYNC DELEGATION TASK FAILED — deleg_1, task 2/3]' }), false);
  assert.equal(isDelivery({ role: 'assistant', content: '[ASYNC DELEGATION COMPLETE' }), false);
  assert.equal(appNudge('[TechTeamUp] Results from background helpers you started on SC-32 came back (the delegation results message just above). Act on them now'), `Helpers' results came back, so asked ${names.assistant} to pick them up`);
  assert.equal(appNudge('[TechTeamUp] A worker on SC-32 ended and nothing else is running for it: SC-32/4 "x" finished. Act'), `A worker finished, so asked ${names.assistant} to pick up the result`);
});

test('a scheduled check attached before the cron sync has seen its job stays scheduled', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const workers = withWorkers({ db, adapter, tasks });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Watch', brief: 'b', start: false });
  workers.attach('SYS-1', { kind: 'cron_job', id: 'abcdef123456', title: 'One-shot check' });
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(workers.get('SYS-1', 1).status, 'scheduled');
  // Seen by the sync, then paused or removed: finished.
  db.prepare("INSERT INTO task_types (cron_job_id, name, enabled) VALUES ('abcdef123456', 'One-shot check', 0)").run();
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(workers.get('SYS-1', 1).status, 'finished');
  // An id that never became a job, attached long ago, is not running for ever.
  workers.attach('SYS-1', { kind: 'cron_job', id: 'neverajob001', title: 'x' });
  db.prepare("UPDATE workers SET created_at = ? WHERE source_id = 'neverajob001'").run(Date.now() - 31 * 60_000);
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(workers.get('SYS-1', 2).status, 'finished');
});

test('one ended worker is "it", several are "them"', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const workers = withWorkers({ db, adapter, tasks });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Watch', brief: 'b', start: false });
  addWorker(db, 'SYS-1', { kind: 'cron_job', id: '000000000009', status: 'finished', ended: Date.now() - 1000, title: 'One-shot check' });
  assert.equal(await workers.settle(), 1);
  assert.match(adapter.runs[0].input, /SYS-1\/1 "One-shot check" finished\. Act on it now: check what it produced/);
});

test("an attached Hermes session with no last_active reads as finished once it has answered and gone quiet", async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const workers = withWorkers({ db, adapter, tasks });
  await tasks.create({ brand: "SYS", project: "Platform", title: "Watch", brief: "b", start: false });
  const at = (Date.now() - 5 * 60_000) / 1000;
  adapter.messagesBySession.api_77 = [{ role: "user", content: "Do the test", timestamp: at - 60 }, { role: "assistant", content: "Done: test passed.", timestamp: at }];
  adapter.session = async (id) => ({ id, ended_at: null, end_reason: null });
  workers.attach("SYS-1", { kind: "hermes_session", id: "api_77", title: "Live test" });
  await workers.refresh(getTask(db, "SYS-1").id);
  const w = workers.get("SYS-1", 1);
  assert.equal(w.status, "finished");
  assert.equal(Math.round(w.ended_at / 1000), Math.round(at));
  // Still mid-work (last message a tool call, recent): running.
  adapter.messagesBySession.api_78 = [{ role: "assistant", content: "", tool_calls: [{ id: "c", function: { name: "terminal", arguments: "{}" } }], timestamp: Date.now() / 1000 }];
  workers.attach("SYS-1", { kind: "hermes_session", id: "api_78", title: "Busy" });
  await workers.refresh(getTask(db, "SYS-1").id);
  assert.equal(workers.get("SYS-1", 2).status, "running");
});

// The worker pass can wake a task while Hermes is at its limit of concurrent runs. The wake
// waits for a run slot as long as it takes, and a pass that waited with it would read no helper
// again for that time (finished ones showing Running, new ones never found) and wake no other
// task for its results. A wake that has to wait waits by itself.
test('a wake waiting for a Hermes run slot never holds up the worker pass or the other tasks', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  adapter.session = async (id) => ({ id });
  adapter.children = async () => [];
  adapter.recentMessages = async () => [];
  let release;
  const slot = new Promise((resolve) => (release = resolve));
  const calls = [];
  const workers = createWorkers({
    db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent', wakeWaitMs: 50,
    onSettle: async (taskId) => {
      calls.push(getTask(db, taskId === getTask(db, 'SYS-1').id ? 'SYS-1' : 'SYS-2').ref);
      if (taskId === getTask(db, 'SYS-1').id) await slot; // Hermes full: this start waits for a slot
      return true;
    },
  });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Waits for a slot', brief: 'b', start: false });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Gets a slot', brief: 'b', start: false });
  const ended = Date.now() - DELIVERY_GRACE_MS - 1000;
  addWorker(db, 'SYS-1', { kind: 'claude_code', id: 'a1', status: 'finished', ended });
  addWorker(db, 'SYS-2', { kind: 'claude_code', id: 'b1', status: 'finished', ended });
  const t0 = Date.now();
  assert.equal(await workers.settle(), 2, 'both woken: one started, one queued for a slot');
  assert.ok(Date.now() - t0 < 2000, `the pass went on after the bounded wait (${Date.now() - t0} ms)`);
  assert.deepEqual(calls.sort(), ['SYS-1', 'SYS-2']);
  assert.deepEqual(workers.waking(), [getTask(db, 'SYS-1').id], 'the queued wake is still waiting');
  // The next pass does not wake the waiting task a second time.
  await workers.settle();
  assert.equal(calls.filter((r) => r === 'SYS-1').length, 1);
  release();
  await until(() => workers.waking().length === 0);
});

// One helper of a batch stops early (failed, or out of steps) while a sibling still runs.
// Hermes leaves its early warning in the session; the task gets a turn for it now, once.
test('an early warning that one helper stopped wakes the task while its sibling still runs', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const workers = withWorkers({ db, adapter, tasks });
  await tasks.create({ brand: 'HC', project: 'Website', title: 'Rebuild', brief: 'b', start: false });
  const task = addWorker(db, 'HC-1', { n: 1, status: 'running', title: 'Lane A' });
  addWorker(db, 'HC-1', { n: 2, status: 'finished', ended: Date.now() - 60_000, title: 'Lane D' });
  const warning = {
    role: 'user',
    content: '[ASYNC DELEGATION TASK FAILED — deleg_ef787fdc, task 4/4]\nOne subagent in a background fan-out you dispatched ran out of steps (max_iterations) before finishing its task while its siblings are still running.',
    timestamp: (Date.now() - 50_000) / 1000,
  };
  adapter.recent = { [task.session_id]: [warning] };
  assert.equal(isDelivery(warning), false, 'not the results');
  assert.equal(await workers.settle(), 1);
  assert.match(adapter.runs[0].input, /^\[TechTeamUp\] A background helper you started on HC-1 stopped before finishing while others are still running/);
  assert.match(adapter.runs[0].input, /Still running: HC-1\/1 "Lane A"/);
  adapter.status.run_1 = { status: 'completed' };
  await until(() => db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_1'").get().status === 'completed');
  assert.equal(await workers.settle(), 0, 'raised once: the turn after it has seen the warning');
});

// A task's wake can be refused because the task was paused while it waited for a run slot
// ("<ref> is paused"), and a release restart can end its wait by the app stopping ("This
// operation was aborted"). Both are refusals by design: what came back while a task is paused
// never wakes it, and start-up picks it up again
// after a restart. Neither is a fault, so neither goes in the error log; a real failure still does.
function waitsForSlot(adapter) {
  const started = [];
  adapter.startRun = ({ input, signal }) => new Promise((resolve, reject) => {
    started.push(input);
    if (!signal) return; // never resolves: Hermes is full
    signal.addEventListener('abort', () => reject(signal.reason instanceof Error ? signal.reason : Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })), { once: true });
  });
  return started;
}

function wakeWith(db, adapter, tasks, errors) {
  adapter.session = async (id) => ({ id });
  adapter.children = async () => [];
  adapter.recentMessages = async () => [];
  return createWorkers({
    db, adapter, claudeDir: '/nonexistent', codexDir: '/nonexistent', wakeWaitMs: 50,
    log: { log() {}, warn() {}, error: (m) => errors.push(m) },
    onSettle: (taskId, info) => tasks.resumeForWorkers(taskId, info),
  });
}

test('pausing a task while its wake waits for a run slot is not logged as an error, and it stays paused', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const errors = [];
  const workers = wakeWith(db, adapter, tasks, errors);
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Paused while waking', brief: 'b', start: false });
  addWorker(db, 'SYS-1', { kind: 'claude_code', id: 'a1', status: 'finished', ended: Date.now() - DELIVERY_GRACE_MS - 1000 });
  const started = waitsForSlot(adapter);
  assert.equal(await workers.settle(), 1, 'queued for a slot');
  assert.equal(started.length, 1);
  tasks.pause('SYS-1', { note: 'hold it' });
  await until(() => workers.waking().length === 0);
  await tick(20);
  assert.deepEqual(errors, [], 'a paused refusal is not an error');
  assert.ok(Number(getTask(db, 'SYS-1').paused_at) > 0, 'still paused');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM task_runs WHERE kind = 'worker'").get().n, 0, 'no worker turn started');
});

test('a paused refusal that comes back inside the wake wait is not logged either', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const errors = [];
  const workers = wakeWith(db, adapter, tasks, errors);
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Paused at once', brief: 'b', start: false });
  addWorker(db, 'SYS-1', { kind: 'claude_code', id: 'a1', status: 'finished', ended: Date.now() - DELIVERY_GRACE_MS - 1000 });
  // Paused just as the run was asked for: the refusal comes back before the wake wait is over.
  adapter.startRun = ({ signal }) => {
    tasks.pause('SYS-1', { note: 'hold it' });
    return signal.aborted ? Promise.reject(signal.reason) : new Promise(() => {});
  };
  assert.equal(await workers.settle(), 0, 'nothing started');
  assert.deepEqual(errors, []);
  assert.ok(Number(getTask(db, 'SYS-1').paused_at) > 0);
});

test('the app stopping while a wake waits for a run slot is not logged as an error', async () => {
  const { db, adapter, tasks } = setup();
  const errors = [];
  const workers = wakeWith(db, adapter, tasks, errors);
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Restart while waking', brief: 'b', start: false });
  addWorker(db, 'SYS-1', { kind: 'claude_code', id: 'a1', status: 'finished', ended: Date.now() - DELIVERY_GRACE_MS - 1000 });
  waitsForSlot(adapter);
  assert.equal(await workers.settle(), 1);
  tasks.stop();
  await until(() => workers.waking().length === 0);
  await tick(20);
  assert.deepEqual(errors, [], 'the restart ending the wait is not an error');
});

test('a wake that really fails is still logged', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const errors = [];
  const workers = wakeWith(db, adapter, tasks, errors);
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Real failure', brief: 'b', start: false });
  addWorker(db, 'SYS-1', { kind: 'claude_code', id: 'a1', status: 'finished', ended: Date.now() - DELIVERY_GRACE_MS - 1000 });
  adapter.startRun = async () => { throw Object.assign(new Error('Hermes said 500'), { status: 500 }); };
  await workers.settle();
  await tick(20);
  assert.equal(errors.length, 1, errors.join('\n'));
  assert.match(errors[0], /^worker settle SYS-1: Hermes said 500/);
});

test('a worker attached after the wake was decided is named as still running, not "nothing else is running"', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Build', brief: 'b', start: false });
  const task = addWorker(db, 'SYS-1', { kind: 'claude_code', id: 'abc', status: 'finished', ended: Date.now() - 60_000, title: 'Copy the photos' });
  // The wake was decided when worker 1 ended; worker 2 was attached before the turn started.
  addWorker(db, 'SYS-1', { n: 2, kind: 'process', id: '4545', status: 'running', title: 'Second copy' });
  assert.equal(await tasks.resumeForWorkers(task.id, { kind: 'worker', ended: [db.prepare('SELECT * FROM workers WHERE task_id = ? AND n = 1').get(task.id)], running: [], delivered: [] }), true);
  const input = adapter.runs.at(-1).input;
  assert.doesNotMatch(input, /nothing else is running/);
  assert.match(input, /^\[TechTeamUp\] A worker on SYS-1 ended: SYS-1\/1 "Copy the photos" finished\./);
  assert.match(input, /Still running: SYS-1\/2 "Second copy"; the task gets another turn when they end\./);
  assert.equal(appNudge(input), `A worker finished, so asked ${names.assistant} to pick up the result`);
});

test('one copy of the agent down holds up only its own tasks, and the pass does not count as a full one', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const workers = withWorkers({ db, adapter, tasks });
  const down = Object.assign(new Error('fetch failed'), { unreachable: true, status: 599 });
  const read = [];
  for (const n of [1, 2, 3]) {
    await tasks.create({ brand: 'SC', project: 'Content', title: `T${n}`, brief: 'b', start: false });
    addWorker(db, `SC-${n}`, { n: 1, id: `child-${n}`, status: 'finished', ended: Date.now() - 1000 });
  }
  const sid = (n) => getTask(db, `SC-${n}`).session_id;
  const place = { [sid(1)]: 'b', [sid(2)]: 'b', [sid(3)]: 'a' };
  adapter.placeOf = (s) => place[s] ?? 'a';
  adapter.recentMessages = async (s) => {
    read.push(s);
    if (place[s] === 'b') throw down;
    return [delivery(Date.now())];
  };
  await assert.rejects(workers.settle(), /fetch failed/);
  assert.deepEqual(read, [sid(1), sid(3)], 'the second task there is not tried, the one elsewhere is');
  await until(() => adapter.runs.length === 1);
  assert.equal(adapter.runs[0].sessionId, sid(3));
});

// A finished check whose wake waited in line for a run slot, and a routine's note that arrived
// meanwhile: the note's turn takes the wake's place and counts as having dealt with the ending, so it
// has to be told of it. Without that the task sat Working with nothing running, saying the check was
// still going.
const noteOf = (run) => String(run.input).split('<memory-context>[TechTeamUp note]')[1] || '';
const lastEnded = (db, id) => until(() => db.prepare('SELECT status FROM task_runs WHERE run_id = ?').get(id)?.status === 'completed');

for (const how of ["a routine's note", "the owner's message"]) {
  test(`${how} that takes the place of a wake waiting for a slot tells the agent which worker ended`, async (t) => {
    const { db, adapter, tasks } = setup();
    t.after(() => tasks.stop());
    const workers = wakeWith(db, adapter, tasks, []);
    await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Renewal', brief: 'b', start: false });
    addWorker(db, 'SYS-1', { kind: 'process', id: '437723', status: 'finished', ended: Date.now() - 60_000, title: 'Second read of the form' });
    const real = adapter.startRun;
    const waiting = waitsForSlot(adapter);
    assert.equal(await workers.settle(), 1, 'queued for a slot');
    assert.match(waiting[0], /A worker on SYS-1 ended/);
    adapter.startRun = real; // a slot comes free just as the other words arrive
    if (how.startsWith('a routine')) await tasks.note('SYS-1', 'Thanks, saved.', { source: 'Another task' });
    else await tasks.message('SYS-1', 'Thanks, saved.');
    await until(() => adapter.runs.length === 1);
    assert.match(adapter.runs[0].input, /Thanks, saved\./);
    assert.match(noteOf(adapter.runs[0]), /SYS-1\/1 "Second read of the form" finished at /);
    await until(() => db.prepare('SELECT COUNT(*) n FROM task_runs').get().n === 1);
    assert.doesNotMatch(db.prepare('SELECT input FROM task_runs').get().input, /Second read/, 'the page shows only the words written');
    // Told once: the next turn is not told again.
    tasks.update('SYS-1', { status: 'needs_you', needs: 'Sign the form' });
    adapter.status.run_1 = { status: 'completed' };
    await lastEnded(db, 'run_1');
    await tasks.message('SYS-1', 'And another thing.');
    await until(() => adapter.runs.some((r) => /another thing/.test(r.input)));
    assert.doesNotMatch(noteOf(adapter.runs.find((r) => /another thing/.test(r.input))), /Second read/);
  });
}

test('a wake names the ended worker itself, so its note does not say it twice; one the agent ended is not told back', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const workers = withWorkers({ db, adapter, tasks });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Build', brief: 'b', start: false });
  addWorker(db, 'SYS-1', { kind: 'process', id: '11', status: 'finished', ended: Date.now() - 60_000, title: 'Full check' });
  assert.equal(await workers.settle(), 1);
  assert.match(adapter.runs[0].input, /SYS-1\/1 "Full check" finished/);
  assert.doesNotMatch(noteOf(adapter.runs[0]), /Full check/);
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Other', brief: 'b', start: false });
  addWorker(db, 'SYS-2', { kind: 'process', id: '12', status: 'finished', ended: Date.now() - 60_000, title: 'Ended by hand' });
  db.prepare('UPDATE workers SET manual = 1 WHERE source_id = ?').run('12');
  await tasks.message('SYS-2', 'Hello');
  await until(() => adapter.runs.length === 2);
  assert.doesNotMatch(noteOf(adapter.runs[1]), /Ended by hand/);
});

// A booked job ahead keeps the usual "nothing running" reminder away, which hid an ending the turn
// never looked at until that job's date.
test('a worker that ends during a turn is raised when only a booked job is left to carry the task', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  tasks.repeatsBy({ carries: () => true, stopsStart: () => null, isDue: () => false });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Renewal', brief: 'b' });
  await until(() => db.prepare('SELECT COUNT(*) n FROM task_runs').get().n === 1);
  addWorker(db, 'SYS-1', { kind: 'process', id: '21', status: 'finished', ended: Date.now() + 1, title: 'Second read' });
  await tick(5);
  adapter.status.run_1 = { status: 'completed' };
  await until(() => adapter.runs.length === 2);
  assert.match(adapter.runs[1].input, /ended during it: SYS-1\/1 "Second read" finished\. The job booked ahead doesn't cover that/);
  assert.equal(appNudge(adapter.runs[1].input), `Reminded ${names.assistant} to set the status`);
  adapter.status.run_2 = { status: 'completed' };
  await lastEnded(db, 'run_2');
  await tick(60);
  assert.equal(adapter.runs.length, 2, 'raised once');
});

test('a look at a quiet worker that gave way to a message in the line is raised again after it', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const workers = wakeWith(db, adapter, tasks, []);
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Long build', brief: 'b', start: false });
  addWorker(db, 'SYS-1', { kind: 'process', id: '31', title: 'Build' });
  db.prepare('UPDATE workers SET active_at = ?, read_at = ? WHERE source_id = ?').run(Date.now() - 25 * 60_000, Date.now(), '31');
  const real = adapter.startRun;
  waitsForSlot(adapter);
  assert.equal(await workers.settle(), 1, 'the look waits for a slot');
  assert.ok(db.prepare('SELECT alerted FROM workers').get().alerted);
  adapter.startRun = real;
  await tasks.message('SYS-1', 'Hello');
  await until(() => workers.waking().length === 0);
  assert.equal(db.prepare('SELECT alerted FROM workers').get().alerted, null, 'not counted as looked at');
});
