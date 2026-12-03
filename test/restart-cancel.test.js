import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, importSeed } from '../src/db.js';
import { createTaskService, RESTART_REASON } from '../src/tasks.js';
import { fakeAgent, seed, quiet, until, tick, settling } from './helpers.js';

// A Hermes restart can end one task's going 'message' run and another's first 'start' run as
// cancelled with error=null. Hermes writes its restart notice into each session as the last
// message. An app that only carries on after failed/interrupted leaves both tasks on Working with
// nothing running until the owner chases them.
const NOTICE = 'Gateway restarting: this turn was interrupted and will not be run again. Send your message again once Hermes reconnects.';

function setupWith() {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = fakeAgent();
  adapter.stopped = [];
  adapter.stopRun = async (id) => {
    adapter.stopped.push(id);
    adapter.status[id] = { status: 'cancelled' };
    return { status: 'stopping' };
  };
  adapter.down = 0;
  adapter.recentMessages = async (sid) => {
    if (adapter.down > 0) {
      adapter.down -= 1;
      throw Object.assign(new Error('Hermes is restarting'), { unreachable: true });
    }
    return (adapter.messagesBySession[sid] || []).slice().reverse();
  };
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 });
  settling(tasks);
  return { db, adapter, tasks };
}

// What the restart leaves behind: the notice in the session, the run cancelled with no error.
function restart(adapter, run, { at = Date.now() / 1000, notice = true, text = NOTICE } = {}) {
  if (notice) (adapter.messagesBySession[run.sessionId] ||= []).push({ role: 'assistant', content: text, timestamp: at });
  adapter.status[run.id] = { status: 'cancelled', error: null };
}

const runRow = (db, id) => db.prepare('SELECT kind, status, error FROM task_runs WHERE run_id = ?').get(id);

test('an owner-answer run cut off by a restart is recorded interrupted and carries on in the same session', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  const task = await tasks.create({ brand: 'SC', project: 'Content', title: "Jordan's answers", brief: 'Follow up her answers', start: true });
  await until(() => adapter.runs.length === 1);
  // Its first turn asked the owner four questions (Needs you); the answers arrived as a message run.
  db.prepare("UPDATE tasks SET status = 'needs_you', needs = '4 decisions' WHERE ref = ?").run(task.ref);
  adapter.status.run_1 = { status: 'completed' };
  await until(() => runRow(db, 'run_1').status === 'completed');
  await tasks.message(task.ref, 'All 4 answered.');
  await until(() => adapter.runs.length === 2);
  assert.equal(runRow(db, 'run_2').kind, 'message');
  restart(adapter, adapter.runs[1]);
  await until(() => adapter.runs.length === 3);
  assert.deepEqual(runRow(db, 'run_2'), { kind: 'message', status: 'interrupted', error: RESTART_REASON });
  assert.equal(adapter.runs[2].sessionId, adapter.runs[1].sessionId, 'same session, no duplicate lane');
  assert.match(adapter.runs[2].input, /^\[TechTeamUp\] The previous run ended with the turn was cut off when the agent restarted; continue the task\.$/);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE ref = ?').get(task.ref).status, 'working');
  await tick(80);
  assert.equal(adapter.runs.length, 3, 'one carry-on only');
});

test('a first run cut off by a restart carries on instead of repeating the brief', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Rebuild', brief: 'Rebuild the site', start: true });
  await until(() => adapter.runs.length === 1);
  // A real last message: the notice follows an earlier line.
  restart(adapter, adapter.runs[0], { text: `Operation interrupted: waiting for model response (5.8s elapsed).\n${NOTICE}` });
  await until(() => adapter.runs.length === 2);
  assert.deepEqual(runRow(db, 'run_1'), { kind: 'start', status: 'interrupted', error: RESTART_REASON });
  assert.equal(db.prepare("SELECT kind FROM task_runs WHERE run_id = 'run_2'").get().kind, 'continue');
  assert.notEqual(adapter.runs[1].input, 'Rebuild the site');
});

test('a cancellation with no restart notice is left alone', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'Do X', start: true });
  await until(() => adapter.runs.length === 1);
  restart(adapter, adapter.runs[0], { notice: false });
  await until(() => runRow(db, 'run_1').status === 'cancelled');
  await tick(80);
  assert.equal(adapter.runs.length, 1);
  assert.equal(runRow(db, 'run_1').error, null);
});

test('a restart notice from before this run does not count', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'Do X', start: true });
  await until(() => adapter.runs.length === 1);
  restart(adapter, adapter.runs[0], { at: Date.now() / 1000 - 3600 });
  await until(() => runRow(db, 'run_1').status === 'cancelled');
  await tick(80);
  assert.equal(adapter.runs.length, 1);
});

test('a pause that cuts the turn is never carried on, even with a restart notice', async (t) => {
  const { adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  const task = await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'Do X', start: true });
  await until(() => adapter.runs.length === 1);
  (adapter.messagesBySession[adapter.runs[0].sessionId] ||= []).push({ role: 'assistant', content: NOTICE, timestamp: Date.now() / 1000 });
  tasks.pause(task.ref, { note: 'hold' });
  await until(() => adapter.stopped.includes('run_1'));
  await tick(120);
  assert.equal(adapter.runs.filter((r) => /continue the task/.test(String(r.input))).length, 0);
});

test('a carry-on that a restart cuts off goes again rather than asking the owner', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  const task = await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'Do X', start: true });
  await until(() => adapter.runs.length === 1);
  restart(adapter, adapter.runs[0]);
  await until(() => adapter.runs.length === 2);
  restart(adapter, adapter.runs[1]);
  await until(() => adapter.runs.length === 3);
  assert.deepEqual(runRow(db, 'run_2'), { kind: 'continue', status: 'interrupted', error: RESTART_REASON });
  assert.equal(db.prepare('SELECT status FROM tasks WHERE ref = ?').get(task.ref).status, 'working');
});

test('Hermes still restarting when the run ends: the check waits for it', async (t) => {
  const { adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'Do X', start: true });
  await until(() => adapter.runs.length === 1);
  adapter.down = 1;
  restart(adapter, adapter.runs[0]);
  await until(() => adapter.runs.length === 2, 4000);
  assert.equal(adapter.down, 0);
});

test("the owner's queued words go first instead of the carry-on", async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  const task = await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'Do X', start: true });
  await until(() => adapter.runs.length === 1);
  await tasks.message(task.ref, 'Is this stuck?');
  restart(adapter, adapter.runs[0]);
  await until(() => adapter.runs.length === 2);
  assert.match(String(adapter.runs[1].input), /Is this stuck\?/);
  assert.equal(runRow(db, 'run_1').status, 'interrupted');
  await tick(80);
  assert.equal(adapter.runs.length, 2);
});

test('a turn cut off by a Hermes shutdown carries on once it is back', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'Do X', start: true });
  await until(() => adapter.runs.length === 1);
  restart(adapter, adapter.runs[0], { text: 'Gateway shutting down: this turn was interrupted and will not be run again. Send your message again once Hermes is back.' });
  await until(() => adapter.runs.length === 2);
  assert.equal(runRow(db, 'run_1').status, 'interrupted');
});

test('the notice merely quoted inside a reply does not count', async (t) => {
  const { adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'Do X', start: true });
  await until(() => adapter.runs.length === 1);
  restart(adapter, adapter.runs[0], { text: `The log said "${NOTICE}" earlier.` });
  await tick(120);
  assert.equal(adapter.runs.length, 1);
});


// A task's first turn can end 'cancelled', error null, the second the gateway's shutdown watchdog
// forces it to exit. The forced exit can come before Hermes writes its restart notice (the
// session's last line is then "Operation interrupted: retrying API call after error (retry
// 2/3)."), so an app that waits for the notice takes it for a deliberate stop and the task sits
// with its first turn lost until the owner writes. A new gateway process since the run started
// is a restart, notice or not.
function withPid(adapter, pid = 1001) {
  adapter.pid = pid;
  adapter.pidDown = 0;
  adapter.instanceId = async () => {
    if (adapter.pidDown > 0) {
      adapter.pidDown -= 1;
      throw Object.assign(new Error('Hermes is restarting'), { unreachable: true });
    }
    return adapter.pid;
  };
}

test('a turn a forced restart cut off before Hermes wrote its notice carries on', async (t) => {
  const { db, adapter, tasks } = setupWith();
  withPid(adapter);
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'Do X', start: true });
  await until(() => adapter.runs.length === 1);
  await until(() => db.prepare("SELECT gateway_pid FROM task_runs WHERE run_id = 'run_1'").get()?.gateway_pid === 1001);
  (adapter.messagesBySession[adapter.runs[0].sessionId] ||= []).push({ role: 'assistant', content: 'Operation interrupted: retrying API call after error (retry 2/3).', timestamp: Date.now() / 1000 });
  adapter.pid = 2002; // the gateway came back as a new process
  restart(adapter, adapter.runs[0], { notice: false });
  await until(() => adapter.runs.length === 2);
  assert.deepEqual(runRow(db, 'run_1'), { kind: 'start', status: 'interrupted', error: RESTART_REASON });
  assert.equal(db.prepare("SELECT kind FROM task_runs WHERE run_id = 'run_2'").get().kind, 'continue');
  await tick(80);
  assert.equal(adapter.runs.length, 2, 'one carry-on only');
});

test('Hermes still coming back when the run ends: the gateway check waits for it', async (t) => {
  const { db, adapter, tasks } = setupWith();
  withPid(adapter);
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'Do X', start: true });
  await until(() => db.prepare("SELECT gateway_pid FROM task_runs WHERE run_id = 'run_1'").get()?.gateway_pid === 1001);
  adapter.pid = 2002;
  adapter.pidDown = 1;
  restart(adapter, adapter.runs[0], { notice: false });
  await until(() => adapter.runs.length === 2, 4000);
  assert.equal(runRow(db, 'run_1').status, 'interrupted');
  assert.equal(adapter.pidDown, 0);
});

test('a cancellation with no notice and the same gateway process is left alone', async (t) => {
  const { db, adapter, tasks } = setupWith();
  withPid(adapter);
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'Do X', start: true });
  await until(() => db.prepare("SELECT gateway_pid FROM task_runs WHERE run_id = 'run_1'").get()?.gateway_pid === 1001);
  restart(adapter, adapter.runs[0], { notice: false });
  await until(() => runRow(db, 'run_1').status === 'cancelled');
  await tick(80);
  assert.equal(adapter.runs.length, 1);
  assert.equal(runRow(db, 'run_1').error, null);
});

test('a pause is never carried on, even when the gateway restarted meanwhile', async (t) => {
  const { db, adapter, tasks } = setupWith();
  withPid(adapter);
  t.after(() => tasks.stop());
  const task = await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'Do X', start: true });
  await until(() => db.prepare("SELECT gateway_pid FROM task_runs WHERE run_id = 'run_1'").get()?.gateway_pid === 1001);
  adapter.pid = 2002;
  tasks.pause(task.ref, { note: 'hold' });
  await until(() => adapter.stopped.includes('run_1'));
  await tick(120);
  assert.equal(adapter.runs.filter((r) => /continue the task/.test(String(r.input))).length, 0);
  assert.equal(runRow(db, 'run_1').status, 'cancelled');
});

test('a run whose gateway process was not known at its start still needs the notice', async (t) => {
  const { db, adapter, tasks } = setupWith();
  withPid(adapter);
  adapter.pidDown = 1000; // unreadable at the start
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'Do X', start: true });
  await until(() => adapter.runs.length === 1);
  await tick(40);
  assert.equal(db.prepare("SELECT gateway_pid FROM task_runs WHERE run_id = 'run_1'").get().gateway_pid, null);
  adapter.pidDown = 0;
  adapter.pid = 2002;
  restart(adapter, adapter.runs[0], { notice: false });
  await until(() => runRow(db, 'run_1').status === 'cancelled');
  await tick(80);
  assert.equal(adapter.runs.length, 1);
});
