import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, importSeed, openDb } from '../src/db.js';
import { createTaskService, runInstructions } from '../src/tasks.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { intakeInstructions } from '../src/ask.js';
import { slotRow } from '../src/views.js';
import { onStrongModel, readStrong, setStrongModel } from '../src/strong.js';
import { fakeAgent, quiet, seed, settling, tick, until } from './helpers.js';

const ENV = { STRONG_MODEL: 'claude-fable-5-2', STRONG_PROVIDER: 'anthropic', STRONG_NAME: 'Fable' };
afterEach(() => setStrongModel(null));

function setup(env = ENV) {
  setStrongModel(env);
  const db = openDb(':memory:');
  importSeed(db, seed);
  const agent = fakeAgent();
  const start = agent.startRun;
  agent.startRun = async (o) => {
    const id = await start(o);
    Object.assign(agent.runs.at(-1), { strong: o.strong });
    return id;
  };
  const tasks = settling(createTaskService({ db, adapter: agent, baseUrl: 'http://x', pollMs: 5, log: quiet }));
  const brand = db.prepare('SELECT name FROM brands LIMIT 1').get().name;
  const end = (extra = {}) => (agent.status[agent.runs.at(-1).id] = { status: 'completed', ...extra });
  return { db, agent, tasks, brand, end };
}

test('a task filed as work that matters most runs on the stronger model, every turn; others do not', async () => {
  const { db, agent, tasks, brand } = setup();
  const a = await tasks.create({ brand, title: 'File the tax return', brief: 'do it', strong: true });
  await until(() => agent.runs.length === 1);
  assert.equal(agent.runs[0].strong, true);
  assert.equal(tasks.publicTask(getTask(db, a.ref)).strong, true);
  await tasks.create({ brand, title: 'Write a post', brief: 'do it' });
  await until(() => agent.runs.length === 2);
  assert.equal(agent.runs[1].strong, undefined);
  tasks.stop();
});

test('marked during its own turn, the next turn starts on it as that one ends, once', async () => {
  const { db, agent, tasks, brand, end } = setup();
  const { ref } = await tasks.create({ brand, title: 'Look at the insurance', brief: 'do it' });
  await until(() => agent.runs.length === 1);
  const r = tasks.setStrong(ref, true);
  assert.match(r.next, /End it now, before doing the work/);
  end({ runtime: { model: 'claude-opus-5-6' } });
  await until(() => agent.runs.length === 2);
  assert.equal(agent.runs[1].strong, true);
  assert.match(String(agent.runs[1].input), /marked this task as work that matters most/);
  assert.equal(getTask(db, ref).strong_go, 0);
  assert.equal(getTask(db, ref).strong_miss, '', 'a turn that was not meant for it is no miss');
  tasks.stop();
});

// A task Waiting on somebody outside, as an agent leaves it.
async function waitingTask({ db, tasks, brand }) {
  const { ref } = await tasks.create({ brand, title: 'Sort the account pool', brief: 'do it', start: false });
  const day = 24 * 3600_000;
  tasks.update(ref, { status: 'waiting', summary: 'Waiting on Jordan', waiting_on: 'Jordan at Acme Supplies', check_at: new Date(Date.now() + 2 * day).toISOString(), give_up_at: new Date(Date.now() + 5 * day).toISOString(), owner_action: 'nothing', our_action: 'nothing' });
  assert.equal(getTask(db, ref).status, 'waiting');
  return ref;
}

// The app's own status review of a task, going.
async function review({ db, agent, tasks }, ref) {
  const n = agent.runs.length;
  db.prepare('UPDATE tasks SET review_requested_at = ? WHERE ref = ?').run(Date.now() + 1, ref);
  await tasks.review(ref);
  await until(() => agent.runs.length === n + 1);
  assert.match(String(agent.runs.at(-1).input), /Reviewing this task because/);
}

test('marked during the reply to a message on a Waiting task: the next turn starts on it, not back to Waiting', async () => {
  const ctx = setup();
  const { db, agent, tasks, end } = ctx;
  const ref = await waitingTask(ctx);
  await tasks.message(ref, 'Build the pool for the team');
  await until(() => agent.runs.length === 1);
  assert.match(tasks.setStrong(ref, true).next, /the next one starts by itself/);
  end();
  await until(() => agent.runs.length === 2 || getTask(db, ref).status === 'waiting');
  assert.equal(getTask(db, ref).status, 'working');
  await until(() => agent.runs.length === 2);
  assert.equal(agent.runs[1].strong, true);
  assert.match(String(agent.runs[1].input), /marked this task as work that matters most/);
  assert.equal(getTask(db, ref).strong_go, 0);
  await tick(80);
  assert.equal(agent.runs.length, 2, 'one carry-on, once');
  tasks.stop();
});

test('an ordinary reply on a Waiting task already marked still goes back to Waiting as it was', async () => {
  const ctx = setup();
  const { db, agent, tasks, end } = ctx;
  const ref = await waitingTask(ctx);
  tasks.setStrong(ref, true, { person: true });
  const was = getTask(db, ref);
  await tasks.message(ref, 'Any news?');
  await until(() => agent.runs.length === 1);
  end();
  await until(() => getTask(db, ref).status === 'waiting');
  const back = getTask(db, ref);
  assert.deepEqual([back.waiting_on, back.check_at, back.give_up_at], [was.waiting_on, was.check_at, was.give_up_at]);
  await tick(80);
  assert.equal(agent.runs.length, 1);
  tasks.stop();
});

test('marked during a status review of a Working task: the next turn starts on it, no question to the owner', async () => {
  const ctx = setup();
  const { db, agent, tasks, brand, end } = ctx;
  const { ref } = await tasks.create({ brand, title: 'Look at the tax', brief: 'do it', start: false });
  await review(ctx, ref);
  tasks.setStrong(ref, true);
  end();
  await until(() => agent.runs.length === 2 || getTask(db, ref).status === 'needs_you');
  assert.equal(getTask(db, ref).status, 'working');
  assert.equal(agent.runs[1].strong, true);
  assert.match(String(agent.runs[1].input), /marked this task as work that matters most/);
  tasks.stop();
});

test('marked during the check of a Waiting task: the next turn starts on it with the wait kept; past its give-up date it goes to the owner', async () => {
  const ctx = setup();
  const { db, agent, tasks, end } = ctx;
  const ref = await waitingTask(ctx);
  await review(ctx, ref);
  tasks.setStrong(ref, true);
  end();
  await until(() => agent.runs.length === 2);
  assert.equal(agent.runs[1].strong, true);
  assert.equal(getTask(db, ref).status, 'waiting');
  end();
  await tick(80);
  assert.equal(agent.runs.length, 2, 'one carry-on, once');
  assert.equal(getTask(db, ref).waiting_on, 'Jordan at Acme Supplies');

  const late = await waitingTask(ctx);
  db.prepare('UPDATE tasks SET give_up_at = ? WHERE ref = ?').run(Date.now() - 1000, late);
  await review(ctx, late);
  tasks.setStrong(late, true);
  end();
  await until(() => getTask(db, late).status === 'needs_you');
  await tick(80);
  assert.equal(agent.runs.length, 3);
  tasks.stop();
});

test('another model answering is shown on the task and told to the next turn, then forgotten', async () => {
  const { db, agent, tasks, brand, end } = setup();
  const { ref } = await tasks.create({ brand, title: 'Pay the bill', brief: 'do it', strong: true });
  await until(() => agent.runs.length === 1);
  end({ runtime: { model: 'claude-opus-5-6' } });
  await until(() => getTask(db, ref).strong_miss === 'claude-opus-5-6');
  await until(() => agent.runs.length === 2); // the nudge: still Working with nothing running
  assert.match(JSON.stringify(agent.runs[1].input), /last turn on this task ran on Claude Opus 5\.6, because Fable was not available/);
  assert.match(slotRow(getTask(db, ref)), /The last turn ran on Opus, as Fable wasn(&#39;|')t available/);
  end({ runtime: { model: 'claude-fable-5-2' } });
  await until(() => getTask(db, ref).strong_miss === '');
  tasks.stop();
});

test('what a person set on the page stays: the assistant cannot change it back', async () => {
  const { db, tasks, brand } = setup();
  const { ref } = await tasks.create({ brand, title: 'Prices', brief: 'x', start: false });
  tasks.setStrong(ref, true, { person: true });
  assert.match(tasks.setStrong(ref, false).kept_as_set, /person set it/);
  assert.equal(getTask(db, ref).strong, 1);
  tasks.setStrong(ref, false, { person: true });
  assert.equal(getTask(db, ref).strong, 0);
  tasks.stop();
});

test("a routine set to that model in the scheduler has its run tasks carry on with it", () => {
  const { db, tasks } = setup();
  const id = db.prepare("INSERT INTO task_types (name, cron_job_id, job_model) VALUES ('Bills', 'abc', 'claude-fable-5-2')").run().lastInsertRowid;
  assert.equal(onStrongModel(db, { ref: 'RUN-7', task_type_id: id }), true);
  assert.equal(onStrongModel(db, { ref: 'ABC-7', task_type_id: id }), false);
  tasks.stop();
});

test('Hermes is asked for the model by id and provider, only on those turns', async () => {
  const bodies = [];
  const fetchImpl = async (url, o) => {
    bodies.push(JSON.parse(o.body));
    return new Response(JSON.stringify({ run_id: 'r1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const h = createHermes({ url: 'http://h', key: 'k', strongModel: readStrong(ENV), fetchImpl, log: quiet });
  await h.startRun({ input: 'a', sessionId: 's', instructions: '', strong: true });
  await h.startRun({ input: 'a', sessionId: 's', instructions: '' });
  assert.equal(bodies[0].model, 'claude-fable-5-2');
  assert.equal(bodies[0].provider, 'anthropic');
  assert.ok(!('model' in bodies[1]));
});

test('with no stronger model set up, nothing about it is said, shown or taken', async () => {
  const { db, agent, tasks, brand } = setup(null);
  const { ref } = await tasks.create({ brand, title: 'Tax', brief: 'x', strong: true });
  await until(() => agent.runs.length === 1);
  assert.equal(agent.runs[0].strong, undefined);
  assert.throws(() => tasks.setStrong(ref, true), /No stronger model/);
  assert.doesNotMatch(slotRow(getTask(db, ref)), /name="model"/);
  assert.doesNotMatch(runInstructions(getTask(db, ref), 'http://x'), /stronger|matters most/);
  assert.doesNotMatch(intakeInstructions('http://x'), /strong=true/);
  tasks.stop();
});

test('the Ask box and every run are told how to tell which work it is for', async () => {
  const { db, tasks, brand } = setup();
  assert.match(intakeInstructions('http://x'), /strong=true.*Judge by what a mistake in the work could do/s);
  const { ref } = await tasks.create({ brand, title: 'Tax', brief: 'x', start: false });
  assert.match(runInstructions(getTask(db, ref), 'http://x'), /runs on the usual model.*strong=true/);
  tasks.setStrong(ref, true);
  assert.match(runInstructions(getTask(db, ref), 'http://x'), /its turns run on Fable/);
  tasks.stop();
});
