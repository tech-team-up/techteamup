import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, importSeed, listTasks, needsCounts, openDb, statusCounts } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { createApp } from '../src/server.js';
import { writeLimit } from '../src/slots.js';
import { withTests } from '../src/testview.js';
import { stillWanted } from '../src/notify.js';
import { fakeAgent, quiet, seed, settling, tick, until } from './helpers.js';

// An automated live check (tap checks) filed throwaway "Test:" tasks and drove
// them to Ready for review, so they sat in the owner's review queue with Approve / Not done until the
// check tidied up. Approving them also left each one's queued "set your status" nudge in the run line,
// ahead of real work, where it would have woken the assistant on a Done task.

const FREE = { accounts: [{ claude: true, state: null, next: true, session: { remaining: 80 }, week: { remaining: 80 } }] };

function service(t, { limit = 6 } = {}) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  writeLimit(db, limit);
  const adapter = fakeAgent();
  const sent = [];
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async (m) => sent.push(m) }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn: true, usage: () => FREE }));
  t.after(() => tasks.stop());
  return { db, adapter, tasks, sent };
}

test('a test task never reaches the owner: not in the lists, counts, badges or alerts', async (t) => {
  const { db, tasks, sent } = service(t);
  const real = await tasks.create({ brand: 'Systems', title: 'Real work', brief: '', start: false });
  const probe = await tasks.create({ brand: 'Systems', title: 'Test: please leave, live check 1', brief: '', start: false, test: true });
  tasks.update(real.ref, { status: 'review', result: 'Built', purpose: 'For testing', next_step: 'nothing' });
  tasks.update(probe.ref, { status: 'review', result: 'Test finished', purpose: 'Test only', next_step: 'nothing', notify: true });
  await tick(50);
  const refs = (o = {}) => listTasks(db, o).map((x) => x.ref);
  assert.deepEqual(refs({ status: 'review', snoozed: false }), [real.ref], 'owner review list has only the real task');
  assert.ok(!refs({ query: 'live check' }).includes(probe.ref), 'search leaves it out too');
  assert.equal(needsCounts(db).total, 1, 'the badge counts only the real task');
  assert.equal(statusCounts(db).review, 1);
  assert.equal(stillWanted(getTask(db, probe.ref)), false, 'its notification is never kept showing');
  assert.ok(!sent.some((m) => String(m).includes(probe.ref)), 'no alert for the test task, even with notify=true');
  assert.equal(getTask(db, probe.ref).notify, 0, 'filed quietly');
  // The check's own view (and the assistant's task_list) still sees it.
  withTests(true, () => {
    assert.deepEqual(listTasks(db, { status: 'review', snoozed: false }).map((x) => x.ref).sort(), [real.ref, probe.ref].sort());
    assert.equal(needsCounts(db).total, 2);
  });
});

test('the live list shows a test task only to a browser that opted in', async (t) => {
  const { db, adapter, tasks } = service(t);
  const probe = await tasks.create({ brand: 'Systems', title: 'Test: please leave, live check 2', brief: '', start: false, test: true });
  tasks.update(probe.ref, { status: 'review', result: 'Test finished', purpose: 'Test only', next_step: 'nothing' });
  const app = createApp({ db, tasks, adapter, mcpToken: 'secret', version: 'test1', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const list = async (cookie = '') => (await (await fetch(`${base}/live-list?path=/&tab=needs_you`, { headers: cookie ? { Cookie: cookie } : {} })).json());
  const owner = await list();
  assert.doesNotMatch(owner.list, new RegExp(probe.ref), 'owner list');
  assert.equal(owner.counts.total, 0);
  const check = await list('ttu_tests=1');
  assert.match(check.list, new RegExp(probe.ref), 'the check browser sees it');
  assert.equal(check.counts.total, 1);
  // Cached per view: the owner asking again straight after never gets the check's list.
  assert.doesNotMatch((await list()).list, new RegExp(probe.ref));
});

test("approving a task to Done drops the app's own turn still waiting in line; the next task gets the slot", async (t) => {
  const { db, adapter, tasks } = service(t, { limit: 1 });
  const busy = await tasks.create({ brand: 'Systems', title: 'Holds the only slot', brief: 'Go' });
  await until(() => adapter.runs.length === 1);
  const probe = await tasks.create({ brand: 'Systems', title: 'Test: tap check', brief: '', start: false, test: true });
  const next = await tasks.create({ brand: 'Systems', title: 'Real work behind it', brief: '', start: false });
  tasks.update(probe.ref, { status: 'review', result: 'Test finished', purpose: 'Test only', next_step: 'nothing' });
  // The app's nudge for the test task joins the line first, then real work.
  const nudge = tasks.startRun(getTask(db, probe.ref), 'nudge', '[TechTeamUp] set the status', { follows: true });
  const work = tasks.startRun(getTask(db, next.ref), 'continue', '[TechTeamUp] carry on');
  await until(() => tasks.slots.queue().length === 2);
  assert.ok(getTask(db, probe.ref).turn_pending, 'nudge written down while it waits');
  tasks.approve(probe.ref);
  assert.equal(await nudge, null, 'the waiting nudge gave way');
  assert.equal(getTask(db, probe.ref).turn_pending, null);
  assert.equal(getTask(db, probe.ref).slot_wait_since, null, 'out of the line');
  assert.deepEqual(tasks.slots.queue().map((w) => w.taskId), [getTask(db, next.ref).id]);
  // The slot frees: the real task goes, and nothing ever runs on the Done test task.
  adapter.status[adapter.runs[0].id] = { status: 'completed' };
  await work;
  await tick(100);
  const ranOn = (ref) => db.prepare('SELECT COUNT(*) AS n FROM task_runs WHERE task_id = ?').get(getTask(db, ref).id).n;
  assert.equal(ranOn(probe.ref), 0);
  assert.equal(ranOn(next.ref), 1);
  void busy;
});

test('a turn let through for a task that went Done while it waited does not run (the owner message still does)', async (t) => {
  const { db, adapter, tasks } = service(t, { limit: 1 });
  await tasks.create({ brand: 'Systems', title: 'Holds the only slot', brief: 'Go' });
  await until(() => adapter.runs.length === 1);
  const done = await tasks.create({ brand: 'Systems', title: 'Closed elsewhere', brief: '', start: false });
  const review = tasks.startRun(getTask(db, done.ref), 'continue', '[TechTeamUp] carry on');
  await tick(30);
  // Done by a route that never touched the waiting turn (e.g. an older process's approve).
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(getTask(db, done.ref).id);
  adapter.status[adapter.runs[0].id] = { status: 'completed' };
  assert.equal(await review.catch(() => null), null);
  await tick(50);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_runs WHERE task_id = ?').get(getTask(db, done.ref).id).n, 0);
});
