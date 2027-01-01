import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { chatsList } from '../src/chatcards.js';
import { getTask, importSeed, listTasks, needsCounts, openDb, statusCounts } from '../src/db.js';
import { writeLimit } from '../src/slots.js';
import { createTaskService } from '../src/tasks.js';
import { fakeAgent, quiet, seed, settling, tick, until } from './helpers.js';

// A card asked at 08:32 was still under Needs you at 09:17 while the turn that had just been given new facts
// for it waited in the line, then ran: the owner was asked for a yes to something already being rewritten.

async function app(t, { limit = 1 } = {}) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  writeLimit(db, limit);
  const adapter = fakeAgent();
  const sent = [];
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async (x) => sent.push(x) }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn: true }));
  const server = await new Promise((r) => {
    const s = createApp({ db, tasks, adapter, mcpToken: 'secret', log: quiet }).listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const get = async (p) => (await fetch(`http://127.0.0.1:${server.address().port}${p}`)).text();
  const panel = async (s) => (await get(`/?tab=${s}`)).split(`data-panel="${s}"`)[1].split('</section>')[0];
  const tab = async (s) => [...new Set([...(await panel(s)).matchAll(/data-task="([A-Z]+-\d+)"/g)].map((m) => m[1]))];
  const count = async (s) => Number((await get('/')).match(new RegExp(`data-tab="${s}"[\\s\\S]*?class="tab-n">(\\d+)<`))[1]);
  const top = async (ref) => JSON.parse(await get(`/t/${ref}/partial`)).top;
  // A task asking its owner something, with the turn that asked it over.
  const asking = async (title, set = {}) => {
    const { ref } = await tasks.create({ brand: 'SC', project: 'Shop', title, brief: 'b', start: false });
    tasks.update(ref, { status: 'needs_you', needs: 'Send it?', context: 'To: Bob', action: 'Send the email', ...set });
    await tick(5); // what follows is later than the card
    return ref;
  };
  const end = async (id) => {
    adapter.status[id] = { status: 'completed' };
    await until(() => db.prepare('SELECT status FROM task_runs WHERE run_id = ?').get(id)?.status === 'completed');
  };
  return { db, tasks, adapter, sent, get, panel, tab, count, top, asking, end };
}

test('a card steps aside while a later turn waits in line and runs, and comes back by itself as it was', async (t) => {
  const { db, tasks, adapter, sent, get, panel, tab, count, top, asking, end } = await app(t);
  const ref = await asking('The email');
  const before = getTask(db, ref);
  assert.deepEqual([await tab('needs_you'), await count('needs_you'), needsCounts(db).total], [[ref], 1, 1]);
  await tasks.create({ brand: 'SC', title: 'Takes the slot', brief: 'busy' });
  const alerts = sent.length;

  const note = tasks.note(ref, 'The cause is fixed.', { source: 'Another task', act: true });
  await until(() => getTask(db, ref).slot_wait_since);
  const aside = async (when) => {
    assert.deepEqual(await tab('needs_you'), [], `${when}: not under Needs you`);
    assert.ok((await tab('working')).includes(ref), `${when}: under Working`);
    assert.deepEqual([await count('needs_you'), needsCounts(db).total, statusCounts(db).needs_you], [0, 0, 0], when);
    assert.equal(await count('working'), (await tab('working')).length, `${when}: counted once`);
    assert.deepEqual(JSON.parse(await get('/queue')).refs, [], `${when}: Next doesn't lead to it`);
    assert.equal(chatsList(db).find((r) => r.group)?.needs ?? 0, 0, when);
    const html = await top(ref);
    assert.match(html, /decide-box k-needs_you at-work/);
    assert.match(html, /is on something new here\. This comes back to you after/);
    assert.match(html, /<i><\/i>Working<\/span>/);
    assert.doesNotMatch(html, /<i><\/i>Needs you<\/span>/);
    assert.match(html, /Go ahead: Send the email/, 'it can still be answered');
  };
  await aside('in line');
  assert.match(await panel('working'), /1st in line|Next to run/);
  await end('run_1');
  await until(() => adapter.runs.length === 2);
  await note;
  await aside('running');
  // Agents still read the status as it is.
  assert.deepEqual(listTasks(db, { status: 'needs_you' }).map((x) => x.ref), [ref]);
  assert.equal(tasks.publicTask(getTask(db, ref)).status, 'needs_you');

  await end('run_2');
  assert.deepEqual([await tab('needs_you'), await count('needs_you')], [[ref], 1]);
  assert.ok(!(await tab('working')).includes(ref));
  assert.doesNotMatch(await top(ref), /at-work/);
  const after = getTask(db, ref);
  for (const k of ['status', 'needs', 'context', 'action', 'needs_at']) assert.equal(after[k], before[k], k);
  assert.equal(sent.length, alerts, 'and nobody is alerted twice');
});

test('the turn that asked, or that says the question still stands, leaves it with the owner', async (t) => {
  const { db, tasks, adapter, tab, asking, end } = await app(t, { limit: 5 });
  const { ref } = await tasks.create({ brand: 'SC', title: 'Asks and carries on', brief: 'b' });
  await tick(5);
  tasks.update(ref, { status: 'needs_you', needs: 'Red or blue?', options: ['Red', 'Blue'] });
  assert.ok(db.prepare("SELECT 1 FROM task_runs WHERE status = 'running'").get(), 'its turn is still going');
  assert.deepEqual(await tab('needs_you'), [ref]);
  await end('run_1');

  const other = await asking('Long job beside it');
  await tasks.note(other, 'Rebuild the lot.', { source: 'Another task', act: true });
  await until(() => adapter.runs.length === 2);
  assert.match(adapter.runs[1].input, /still has a question open for .*put it back in front of them now: task_update\(ref "SC-2", status "needs_you"\)/s);
  assert.deepEqual(await tab('needs_you'), [ref]);
  tasks.update(other, { summary: 'Half way.' });
  assert.deepEqual(await tab('needs_you'), [ref], 'a summary says nothing about the question');
  await tick(5);
  tasks.update(other, { status: 'needs_you' });
  assert.deepEqual((await tab('needs_you')).sort(), [ref, other].sort());
  assert.equal(getTask(db, other).action, 'Send the email', 'with its card as it was');
});

test('work that is not going, questions part-way through and a pause leave the card where it is', async (t) => {
  const { db, tasks, tab, asking } = await app(t);
  // Held in the line (its agent is paused): nothing is being done, so it still needs the owner.
  await tasks.create({ brand: 'SC', title: 'Takes the slot', brief: 'busy' });
  const ref = await asking('Waits on a paused agent');
  tasks.note(ref, 'News.', { source: 'Another task', act: true }).catch(() => {});
  await until(() => getTask(db, ref).slot_wait_since);
  assert.deepEqual(await tab('needs_you'), []);
  db.prepare('UPDATE agents SET paused_at = ?').run(Date.now());
  tasks.update(ref, { summary: 'x' });
  assert.deepEqual(await tab('needs_you'), [ref]);
  db.prepare('UPDATE agents SET paused_at = NULL').run();

  const set = await asking('A set', { context: undefined, action: undefined, needs: 'Two things', questions: [{ question: 'One?' }, { question: 'Two?' }] });
  await tick(5);
  db.prepare("INSERT INTO task_runs (run_id, task_id, kind, input, created_at) VALUES ('r-set', ?, 'results', '', ?)").run(getTask(db, set).id, Date.now());
  tasks.update(set, { summary: 'y' });
  assert.deepEqual(await tab('needs_you'), [set]);
});

test('work sent for review steps aside the same way', async (t) => {
  const { db, tasks, adapter, tab, top, end } = await app(t, { limit: 5 });
  const { ref } = await tasks.create({ brand: 'SC', title: 'Finished', brief: 'b', start: false });
  tasks.update(ref, { status: 'review', summary: 's', result: 'Done.', purpose: 'p', next_step: 'nothing' });
  await tick(5);
  await tasks.note(ref, 'One more thing.', { source: 'A routine', act: true });
  await until(() => adapter.runs.length === 1);
  assert.deepEqual(await tab('needs_you'), []);
  assert.match(await top(ref), /decide-box k-review at-work/);
  assert.doesNotMatch(adapter.runs[0].input, /still has a question open/);
  await end('run_1');
  assert.deepEqual(await tab('needs_you'), [ref]);
  assert.equal(getTask(db, ref).status, 'review');
});
