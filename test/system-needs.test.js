import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, importSeed, getTask } from '../src/db.js';
import { createTaskService, NEEDS_MAX } from '../src/tasks.js';
import { fakeAgent, seed, settling, until } from './helpers.js';

// Hermes' failure text when the model service refuses a turn, word for word (over 300 characters with the prefix
// the app adds). The same text without the refusal is Hermes itself broken, which is waited out: agent-fault.test.js.
const HERMES_FAILURE = "⚠️ Something went wrong and I couldn't finish this reply. The AI model service rejected the request.\nUse /retry to try again, or /new to start a fresh conversation. Technical details are in the gateway log (`hermes logs`). This turn did not complete. Some actions may already have run; verify their effects before resending.";

function setupLogged() {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = fakeAgent();
  const sent = [];
  const errors = [];
  const log = { log() {}, error: (...a) => errors.push(a.join(' ')) };
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async (t) => sent.push(t) }, baseUrl: 'https://app.test', log, pollMs: 10 }));
  return { db, adapter, sent, errors, tasks };
}

test('a run that fails with a long Hermes error still puts the task to the owner, full reason in context', async (t) => {
  const { db, adapter, sent, errors, tasks } = setupLogged();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b' });
  adapter.status.run_1 = { status: 'failed', error: HERMES_FAILURE };
  await until(() => adapter.runs.length === 2);
  adapter.status.run_2 = { status: 'failed', error: `${HERMES_FAILURE}\n\n${HERMES_FAILURE}` };
  await until(() => getTask(db, 'SC-1').status === 'needs_you');
  const task = getTask(db, 'SC-1');
  assert.ok(task.needs.length <= NEEDS_MAX, `needs is ${task.needs.length} characters`);
  assert.doesNotMatch(task.needs, /\n/);
  assert.match(task.needs, /^Assistant's run failed: ⚠️ Something went wrong/);
  assert.match(task.needs, /…$/);
  // Nothing of the reason is lost: the whole of it is in context.
  assert.ok(task.context.includes(HERMES_FAILURE.replace(/\s+/g, ' ')), task.context);
  assert.match(sent.at(-1), /needs you: Assistant's run failed/);
  assert.deepEqual(errors, []);
});

test('a carry-on that cannot start with a long refusal still puts the task to the owner', async (t) => {
  const { db, adapter, errors, tasks } = setupLogged();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b' });
  const refusal = `The agent refused the run: ${HERMES_FAILURE}`;
  const start = adapter.startRun;
  adapter.startRun = async (args) => {
    if (adapter.runs.length >= 1) throw new Error(refusal);
    return start(args);
  };
  adapter.status.run_1 = { status: 'failed', error: 'boom' };
  await until(() => getTask(db, 'SC-1').status === 'needs_you');
  const task = getTask(db, 'SC-1');
  assert.ok(task.needs.length <= NEEDS_MAX, `needs is ${task.needs.length} characters`);
  assert.match(task.needs, /^Assistant's run failed: The agent refused the run/);
  assert.ok(task.context.includes(refusal.replace(/\s+/g, ' ')), task.context);
  // The start failure is logged once, and the card that follows does not throw.
  assert.equal(errors.length, 1, errors.join('\n'));
  assert.match(errors[0], /^afterRun start failed for SC-1/);
});

test('a short system needs is kept as it is, with no context added', () => {
  const { tasks, db } = setupLogged();
  return (async () => {
    await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b', start: false });
    tasks.update('SC-1', { status: 'needs_you', needs: 'Assistant\'s run failed: boom', system: true });
    const task = getTask(db, 'SC-1');
    assert.equal(task.needs, "Assistant's run failed: boom");
    assert.equal(task.context, '');
    tasks.update('SC-1', { status: 'needs_you', needs: `Long ${'x '.repeat(200)}`, context: 'Existing detail', system: true });
    const t2 = getTask(db, 'SC-1');
    assert.ok(t2.needs.length <= NEEDS_MAX);
    assert.match(t2.context, /^Long x x/);
    assert.match(t2.context, /Existing detail$/);
    tasks.stop();
  })();
});

test('an owner-facing (assistant) needs over the limit is still refused', async (t) => {
  const { tasks } = setupLogged();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b', start: false });
  assert.throws(() => tasks.update('SC-1', { status: 'needs_you', needs: 'x'.repeat(NEEDS_MAX + 1) }), /the limit is 300/);
});
