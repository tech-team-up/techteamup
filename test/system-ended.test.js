import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, importSeed, getTask } from '../src/db.js';
import { createErrorLog } from '../src/errors.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { createTaskService, RESTART_CARRY_MAX } from '../src/tasks.js';
import { createAsk } from '../src/ask.js';
import { RESTART_CUT } from '../src/runtasks.js';
import { appNudge } from '../src/timeline.js';
import { fakeAgent, quiet, seed, settling, tick, until } from './helpers.js';

// Hermes can end a turn itself without restarting: after its machine stalled, eight turns had lost their
// hold on their sessions and were ended together. It reports them cancelled, as it does the owner's
// own stop, and only the exit reason tells them apart. The app read none of it, so the tasks said Working
// with nothing going on.
const LOST = 'interrupted_by_system(session_turn_lease_lost)';
const LOST_IN_CALL = 'interrupted_during_api_call(session_turn_lease_lost)';

// The fake agent, with each run's ending read through the real Hermes adapter.
function service(t) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = fakeAgent();
  const plain = adapter.getRun;
  const hermes = createHermes({ url: 'http://h.test', key: 'k', log: quiet, fetchImpl: async (url) => new Response(JSON.stringify(await plain(/runs\/([^/?]+)/.exec(url)[1])), { status: 200, headers: { 'content-type': 'application/json' } }) });
  adapter.getRun = hermes.getRun;
  adapter.instanceId = async () => 1001; // the same process throughout, and no notice in the session
  adapter.recentMessages = async (sid) => (adapter.messagesBySession[sid] || []).slice().reverse();
  adapter.stopped = [];
  adapter.stopRun = async (id) => void adapter.stopped.push(id);
  const errors = createErrorLog({ db, build: 'b1', isOlderBuild: () => false });
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, errors }));
  t.after(() => tasks.stop());
  const cut = (n, turn_exit_reason = LOST) => (adapter.status[`run_${n}`] = { status: 'cancelled', turn_exit_reason });
  const hears = (ref, content) => (adapter.messagesBySession[getTask(db, ref).session_id] ||= []).push({ role: 'user', content, timestamp: Date.now() / 1000 });
  const row = (n) => db.prepare('SELECT kind, status, error FROM task_runs WHERE run_id = ?').get(`run_${n}`);
  return { db, adapter, tasks, errors, cut, hears, row };
}
const file = (tasks) => tasks.create({ brand: 'SC', title: 'T', brief: 'Do the thing' });

for (const reason of [LOST, LOST_IN_CALL]) {
  test(`a turn Hermes ended itself carries on once and is in the error log: ${reason}`, async (t) => {
    const { db, adapter, tasks, errors, cut, hears, row } = service(t);
    await file(tasks);
    hears('SC-1', 'Do the thing');
    cut(1, reason);
    await until(() => adapter.runs.length === 2);
    assert.equal(row(1).status, 'interrupted');
    assert.match(row(1).error, /session turn lease lost/);
    assert.equal(row(2).kind, 'continue');
    assert.equal(adapter.runs[1].sessionId, adapter.runs[0].sessionId);
    assert.doesNotMatch(adapter.runs[1].input, /Do the thing/, 'words the conversation holds are not sent twice');
    assert.match(appNudge(adapter.runs[1].input), /carry on/);
    assert.equal(getTask(db, 'SC-1').status, 'working');
    assert.equal(errors.groups().filter((g) => /session turn lease lost/.test(g.message)).length, 1);
    await tick(80);
    assert.equal(adapter.runs.length, 2, 'one carry-on only');
  });
}

test("the owner's message in the turn is not lost: it goes with the carry-on when the conversation never got it", async (t) => {
  const { db, adapter, tasks, cut, hears, row } = service(t);
  await file(tasks);
  hears('SC-1', 'Do the thing');
  db.prepare("UPDATE tasks SET status = 'needs_you', needs = 'Which colour?' WHERE ref = 'SC-1'").run();
  adapter.status.run_1 = { status: 'completed' };
  await until(() => row(1).status === 'completed');
  await tasks.message('SC-1', 'Make the border blue');
  await until(() => adapter.runs.some((r) => /Make the border blue/.test(String(r.input))));
  const n = adapter.runs.findIndex((r) => /Make the border blue/.test(String(r.input))) + 1;
  assert.equal(row(n).kind, 'message');
  cut(n);
  await until(() => adapter.runs.length === n + 1);
  assert.match(adapter.runs[n].input, /Make the border blue/);
  assert.match(appNudge(adapter.runs[n].input), /carry on/);
  // That turn goes the same way before it is written down: the words still go with the next one.
  cut(n + 1);
  await until(() => adapter.runs.length === n + 2);
  assert.match(adapter.runs[n + 1].input, /Make the border blue/);
  hears('SC-1', 'Make the border blue');
  cut(n + 2);
  await until(() => adapter.runs.length === n + 3);
  assert.doesNotMatch(adapter.runs[n + 2].input, /Make the border blue/);
});

test('a carry-on ended the same way goes again, and after a run of them the owner decides', async (t) => {
  const { db, adapter, tasks, cut } = service(t);
  await file(tasks);
  for (let n = 1; n <= RESTART_CARRY_MAX + 2; n++) {
    await until(() => adapter.runs.length === n);
    cut(n);
  }
  await until(() => getTask(db, 'SC-1').status === 'needs_you');
  assert.equal(adapter.runs.length, RESTART_CARRY_MAX + 2);
  assert.match(getTask(db, 'SC-1').needs, /carry-on turns in a row/);
  assert.doesNotMatch(getTask(db, 'SC-1').needs, /restarted/, 'it did not restart');
});

test("a person's stop stays a stop, with or without a reason", async (t) => {
  for (const reason of ['interrupted_by_user', 'interrupted_during_api_call', null]) {
    const { adapter, tasks, errors, cut, row } = service(t);
    await file(tasks);
    cut(1, reason);
    await until(() => row(1).status !== 'running');
    await tick(80);
    assert.equal(row(1).status, 'cancelled');
    assert.equal(adapter.runs.length, 1);
    assert.equal(errors.groups().length, 0);
  }
});

test('a pause stays a pause when Hermes ends the turn itself at the same moment', async (t) => {
  const { adapter, tasks, errors, cut, row } = service(t);
  await file(tasks);
  tasks.pause('SC-1', { note: 'hold' });
  await until(() => adapter.stopped.includes('run_1'));
  cut(1);
  await until(() => row(1).status !== 'running');
  await tick(100);
  assert.equal(row(1).status, 'cancelled');
  assert.equal(adapter.runs.filter((r) => /continue the task/.test(String(r.input))).length, 0);
  assert.equal(errors.groups().filter((g) => /lease/.test(g.message)).length, 0);
});

test('an ask Hermes ended itself is asked again', async (t) => {
  const { db, adapter, tasks, cut } = service(t);
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => ask.stop?.());
  const id = ask.start('Order more labels');
  await until(() => adapter.runs.length === 1);
  cut(1);
  await until(() => adapter.runs.length === 2);
  assert.equal(adapter.runs[1].input, adapter.runs[0].input);
  adapter.status.run_2 = { status: 'completed', output: (await tasks.create({ brand: 'SC', title: 'Labels', brief: 'b', start: false, ask: id })).ref };
  await until(() => ask.get(id)?.status === 'done');
});

test('the live stream and the poll agree on how the run ended', async () => {
  const run = { run_id: 'a', status: 'cancelled', turn_exit_reason: LOST };
  const hermes = createHermes({
    url: 'http://h.test', key: 'k', log: quiet,
    fetchImpl: async (url) => (url.endsWith('/events') ? new Response(`data: ${JSON.stringify({ event: 'run.cancelled', ...run })}\n\n`, { status: 200 }) : new Response(JSON.stringify(run), { status: 200, headers: { 'content-type': 'application/json' } })),
  });
  const seen = [];
  await hermes.streamRun('a', (ev) => seen.push(ev));
  const r = await hermes.getRun('a');
  assert.equal(seen[0].event, 'run.interrupted');
  assert.equal(r.status, 'interrupted');
  assert.equal(seen[0].error, r.error);
});

test('a routine run Hermes ended itself counts as cut off, a stopped one does not', () => {
  assert.match(LOST, RESTART_CUT);
  assert.match(LOST_IN_CALL, RESTART_CUT);
  assert.doesNotMatch('interrupted_by_user', RESTART_CUT);
  assert.doesNotMatch('interrupted_during_api_call', RESTART_CUT);
});
