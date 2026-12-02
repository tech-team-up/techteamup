import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkers } from '../src/workers.js';
import { getTask } from '../src/db.js';
import { setup, until } from './helpers.js';

// Background processes an agent starts for a task (usually `hermes -z` under nohup) are workers
// too. They were attached as `hermes_session` with id `pid-<n>`, polled as Hermes sessions that
// never existed (a 404 logged on every poll) and marked finished 30 minutes after attach whatever
// the process was doing .

const notFound = (id) => Object.assign(new Error(`Hermes GET /api/sessions/${id}/messages?limit=500 -> 404 session_not_found`), { status: 404 });

// Hermes as the API answers it: a session it doesn't have is a 404.
function withSessions(adapter, sessions) {
  adapter.calls = [];
  adapter.messages = async (id) => {
    adapter.calls.push(id);
    if (!sessions[id]) throw notFound(id);
    return sessions[id].msgs;
  };
  adapter.session = async (id) => {
    if (!sessions[id]) throw notFound(id);
    return sessions[id].meta;
  };
  return adapter;
}

// The agent's host, as the read-only process bridge answers: one entry per PID asked.
function processHost(state) {
  const read = async (pids) => {
    read.calls.push(pids.slice());
    if (read.down) throw new Error('procs host answered exit 255');
    return { now: Date.now() / 1000, procs: Object.fromEntries(pids.map((p) => [p, state[p] || { alive: false }])) };
  };
  read.calls = [];
  return read;
}

const recorder = () => {
  const errors = [];
  return { errors, log: { log() {}, error: (m) => errors.push(String(m)) } };
};
// The worker was attached `ms` ago.
const age = (db, id, ms) => db.prepare('UPDATE workers SET started_at = started_at - ?, created_at = created_at - ? WHERE id = ?').run(ms, ms, id);

async function parent(tasks) {
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Parent', brief: 'b', start: false });
}

test('a hermes -z worker attached the old way (hermes_session, pid-<n>) is a background process: never polled as a session, no error log, running while its process runs, past 30 minutes too', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  withSessions(adapter, {});
  const state = { 12345: { alive: true, started_at: (Date.now() - 40 * 60_000 - 5000) / 1000, adapter: false, session_id: null } };
  const procs = processHost(state);
  const { errors, log } = recorder();
  const workers = createWorkers({ db, adapter, log, procs });
  await parent(tasks);
  const r = workers.attach('SYS-1', { kind: 'hermes_session', id: 'pid-12345', title: 'TEST pid worker' });
  assert.equal(r.worker, 'SYS-1/1');
  let w = workers.get('SYS-1', 1);
  assert.equal(w.kind, 'process');
  assert.equal(w.source_id, '12345');
  // The same process attached again, either way, is the same worker.
  assert.equal(workers.attach('SYS-1', { kind: 'process', id: '12345', title: 'again' }).already, true);
  assert.equal(workers.attach('SYS-1', { kind: 'hermes_session', id: 'pid-12345', title: 'again' }).already, true);
  const taskId = getTask(db, 'SYS-1').id;
  for (let i = 0; i < 4; i++) await workers.refresh(taskId);
  // Attached 40 minutes ago (just after the process started) and still running: the process
  // says so, not a timer.
  age(db, w.id, 40 * 60_000);
  for (let i = 0; i < 3; i++) await workers.refresh(taskId);
  await workers.retime(); // the start-up path
  workers.update('SYS-1', 1, { note: 'checking' }); // the worker_update path
  await workers.refresh(taskId);
  w = workers.get('SYS-1', 1);
  assert.equal(w.status, 'running');
  assert.equal(w.ended_at, null);
  assert.deepEqual(adapter.calls, [], 'a plain process is never read as a Hermes session');
  assert.deepEqual(errors, []);
  assert.ok(procs.calls.length >= 7);
  // The process ends: the worker ends when it is seen gone, and the task can move on.
  const before = Date.now();
  state[12345] = { alive: false };
  await workers.refresh(taskId);
  w = workers.get('SYS-1', 1);
  assert.equal(w.status, 'finished');
  assert.ok(w.ended_at >= before && w.ended_at <= Date.now());
  assert.ok(w.settled_at, 'its end is final: not read again');
  assert.deepEqual(errors, []);
});

test('a hermes -z run shows its own Hermes session as its steps and ends when the run did, not when it was noticed', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const t0 = Date.now() - 10 * 60_000;
  const runEnd = Date.now() - 4 * 60_000;
  const session = {
    msgs: [
      { role: 'user', content: 'Build the Pet Trade World brand package', timestamp: t0 / 1000 + 20 },
      { role: 'assistant', content: 'Reading the brief.', tool_calls: [{ id: 'c1', function: { name: 'terminal', arguments: '{"command":"ls"}' } }], timestamp: t0 / 1000 + 30 },
    ],
    meta: { id: '20261024_210301_6d5a14', source: 'oneshot', started_at: t0 / 1000 + 15, ended_at: null, model: 'gpt-6-astra' },
  };
  withSessions(adapter, { '20261024_210301_6d5a14': session });
  const state = { 3050208: { alive: true, started_at: t0 / 1000, adapter: true, session_id: '20261024_210301_6d5a14' } };
  const { errors, log } = recorder();
  const workers = createWorkers({ db, adapter, log, procs: processHost(state) });
  await parent(tasks);
  workers.attach('SYS-1', { kind: 'process', id: '3050208', title: 'Astra brand package: trade show' });
  const taskId = getTask(db, 'SYS-1').id;
  await workers.refresh(taskId);
  let w = workers.get('SYS-1', 1);
  assert.equal(w.status, 'running');
  assert.equal(w.run_session, '20261024_210301_6d5a14');
  assert.equal(w.started_at, Math.round(t0), 'started when the process started');
  assert.equal(w.now_line, 'Reading the brief.');
  assert.equal(w.model, 'gpt-6-astra');
  assert.equal((await workers.source(w)).msgs.length, 2);
  // The run finished four minutes ago; the process is gone now.
  session.msgs.push({ role: 'assistant', content: 'Done: package built.', timestamp: runEnd / 1000 - 5 });
  session.meta.ended_at = runEnd / 1000;
  session.meta.end_reason = 'agent_close';
  state[3050208] = { alive: false };
  await workers.refresh(taskId);
  w = workers.get('SYS-1', 1);
  assert.equal(w.status, 'finished');
  assert.equal(w.ended_at, Math.round(runEnd));
  assert.equal(w.now_line, null);
  assert.deepEqual(errors, []);
});

test('a PID taken over by a newer process means the worker ended', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  withSessions(adapter, {});
  const state = { 777: { alive: true, started_at: 1000, adapter: false, session_id: null } };
  const workers = createWorkers({ db, adapter, log: recorder().log, procs: processHost(state) });
  await parent(tasks);
  workers.attach('SYS-1', { kind: 'process', id: 'pid-777', title: 'Rebuild the images' });
  const taskId = getTask(db, 'SYS-1').id;
  await workers.refresh(taskId);
  assert.equal(workers.get('SYS-1', 1).status, 'running');
  state[777] = { alive: true, started_at: 5000, adapter: false, session_id: null };
  await workers.refresh(taskId);
  assert.equal(workers.get('SYS-1', 1).status, 'finished');
});

test('process host unreachable or not configured: state kept, the outage logged once not every poll, worker_update still ends it', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  withSessions(adapter, {});
  const procs = processHost({});
  procs.down = true;
  const { errors, log } = recorder();
  const workers = createWorkers({ db, adapter, log, procs });
  await parent(tasks);
  workers.attach('SYS-1', { kind: 'process', id: '4242', title: 'Long export' });
  const taskId = getTask(db, 'SYS-1').id;
  for (let i = 0; i < 6; i++) await workers.refresh(taskId);
  assert.equal(workers.get('SYS-1', 1).status, 'running');
  assert.ok(errors.length <= 1, `logged ${errors.length} times`);
  // No host at all (e.g. the app runs without the bridge): never guessed at, ended by hand.
  const bare = createWorkers({ db, adapter, log, procs: null });
  await bare.refresh(taskId);
  assert.equal(bare.get('SYS-1', 1).status, 'running');
  bare.update('SYS-1', 1, { status: 'finished', note: 'export done' });
  await until(() => bare.get('SYS-1', 1).settled_at);
  assert.equal(bare.get('SYS-1', 1).status, 'finished');
  assert.ok(errors.length <= 1);
  assert.throws(() => workers.attach('SYS-1', { kind: 'process', id: 'not-a-pid', title: 'x' }), /PID/);
});

test('a Hermes session id that never existed: quiet while it may still be starting, then failed at its attach time with a note, no invented end', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  withSessions(adapter, {});
  const { errors, log } = recorder();
  const workers = createWorkers({ db, adapter, log });
  await parent(tasks);
  workers.attach('SYS-1', { kind: 'hermes_session', id: 'api_nope_123', title: 'Wrong id' });
  const taskId = getTask(db, 'SYS-1').id;
  for (let i = 0; i < 3; i++) await workers.refresh(taskId);
  let w = workers.get('SYS-1', 1);
  assert.equal(w.status, 'running');
  assert.deepEqual(errors, []);
  age(db, w.id, 40 * 60_000);
  await workers.refresh(taskId);
  w = workers.get('SYS-1', 1);
  assert.equal(w.status, 'failed');
  assert.equal(w.ended_at, w.started_at);
  assert.match(w.note, /no session api_nope_123/);
  assert.deepEqual(errors, []);
});

test('pausing a task tells the stop-only turn which PID to stop', async (t) => {
  const ctx = setup();
  const { db, adapter, tasks } = ctx;
  t.after(() => tasks.stop());
  adapter.stopRun = async (id) => {
    adapter.status[id] = { status: 'cancelled' };
    return { run_id: id, status: 'stopping' };
  };
  adapter.lastMessage = async () => null;
  await tasks.create({ brand: 'SYS', title: 'Build the brand packages', brief: 'Do it' });
  const task = getTask(db, 'SYS-1');
  createWorkers({ db, adapter, log: recorder().log, procs: processHost({ 3050208: { alive: true, started_at: 1, adapter: false, session_id: null } }) }).attach('SYS-1', { kind: 'hermes_session', id: 'pid-3050208', title: 'Astra brand package' });
  tasks.pause('SYS-1', { note: 'pause it' });
  await until(() => adapter.runs.length === 2);
  assert.match(adapter.runs[1].input, /SYS-1\/1 "Astra brand package" \(background process, PID 3050208 on the agent's host: kill it\)/);
  assert.equal(task.id, getTask(db, 'SYS-1').id);
});

test('a process that ends is noticed on its own check even while every Hermes read hangs', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  // Hermes answering nothing at all (a busy gateway): every read waits for ever.
  adapter.messages = () => new Promise(() => {});
  adapter.session = () => new Promise(() => {});
  const state = { 555: { alive: true, started_at: Date.now() / 1000 - 30, adapter: false, session_id: null }, 556: { alive: true, started_at: Date.now() / 1000 - 30, adapter: false, session_id: null } };
  const { errors, log } = recorder();
  const workers = createWorkers({ db, adapter, log, procs: processHost(state) });
  await parent(tasks);
  workers.attach('SYS-1', { kind: 'process', id: '555', title: 'Plain export' });
  workers.attach('SYS-1', { kind: 'process', id: '556', title: 'Still going' });
  // A helper whose Hermes read never returns sits in the same task.
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at) VALUES (?, 3, 'hermes_subagent', 'child_x', 'Helper', '', 'running', ?, ?)").run(getTask(db, 'SYS-1').id, Date.now(), Date.now());
  await until(() => workers.get('SYS-1', 1).proc_start && workers.get('SYS-1', 2).proc_start);
  state[555] = { alive: false };
  const before = Date.now();
  assert.equal(await workers.checkProcesses(), 1);
  const w = workers.get('SYS-1', 1);
  assert.equal(w.status, 'finished');
  assert.ok(w.ended_at >= before && w.ended_at - before < 1000, 'ended when it was seen gone, at once');
  assert.equal(workers.get('SYS-1', 2).status, 'running');
  assert.equal(workers.get('SYS-1', 3).status, 'running');
  assert.deepEqual(errors, []);
});
