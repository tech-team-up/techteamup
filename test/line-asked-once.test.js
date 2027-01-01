// Every list of projects froze the app for 1.7 s while a card stood aside for newer work in the run line
// (db.js atWork): each of 158 projects asked afresh which cards stand aside, and each answer built the whole
// line, which reads every waiting task in full. Lists now ask once, and the line is asked only about the cards
// in question. Pinned by the number of full task reads, never by timing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { atWork, getTask, importSeed, openDb, statusCounts } from '../src/db.js';
import { createApp } from '../src/server.js';
import { intakeCatalogue } from '../src/ask.js';
import { listProjects, overview } from '../src/projects.js';
import { createSlots, writeLimit } from '../src/slots.js';
import { createTaskService } from '../src/tasks.js';
import { fakeAgent, quiet, seed, tick } from './helpers.js';

const PROJECTS = 12;
const WAITING = 8;

// Counts reads of the full task row, and how often which cards stand aside is worked out.
function countReads(db) {
  const seen = new WeakSet();
  const n = { tasks: 0, asked: 0 };
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const st = prepare(sql);
    const what = /AS used_cost/.test(sql) ? 'tasks' : /AS going FROM tasks/.test(sql) ? 'asked' : null;
    if (what && !seen.has(st)) {
      seen.add(st);
      for (const m of ['get', 'all']) {
        const f = st[m].bind(st);
        st[m] = (...a) => {
          n[what]++;
          return f(...a);
        };
      }
    }
    return st;
  };
  return n;
}

async function fullLine(t) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  writeLimit(db, 1);
  const reads = countReads(db);
  const adapter = fakeAgent();
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 60_000, slotsOn: true });
  t.after(() => tasks.stop());
  const make = async (title, project) => getTask(db, (await tasks.create({ brand: 'SYS', project, title, brief: 'b', start: false })).ref);
  for (let i = 0; i < PROJECTS; i++) await make(`One of project ${i}`, `Project ${i}`);
  const card = await make('The email', 'Project 0');
  tasks.update(card.ref, { status: 'needs_you', needs: 'Send it?', options: ['Yes', 'No'] });
  const shown = await make('The other email', 'Project 1');
  tasks.update(shown.ref, { status: 'needs_you', needs: 'Send this one?', options: ['Yes', 'No'] });
  await tick(5); // what follows is later than the card
  tasks.slots.keep((await make('Has the slot', 'Project 2')).id);
  for (let i = 0; i < WAITING; i++) {
    const w = await make(`Waiting ${i}`, 'Project 3');
    tasks.slots.acquire({ id: w.id, ref: w.ref, priority: 'normal' }).catch(() => {});
  }
  tasks.slots.acquire({ id: card.id, ref: card.ref, priority: 'normal' }).catch(() => {});
  assert.equal(tasks.slots.queue().length, WAITING + 1);
  assert.deepEqual([...atWork(db)], [card.id], 'the card stands aside');
  return { db, tasks, adapter, reads, card };
}

test('a list of projects asks once which cards stand aside, and only about those cards', async (t) => {
  const { db, tasks, adapter, reads } = await fullLine(t);
  const cost = (what, fn) => {
    Object.assign(reads, { tasks: 0, asked: 0 });
    const out = fn();
    assert.ok(reads.asked <= 1, `${what}: worked out ${reads.asked} times`);
    assert.ok(reads.tasks <= 1, `${what}: ${reads.tasks} full task reads for one card`);
    return out;
  };
  const list = cost('projects_list', () => listProjects(db));
  assert.ok(list.length >= PROJECTS);
  const of = (name) => list.find((p) => p.name === name);
  assert.deepEqual([of('Project 0').open_tasks, of('Project 0').needs_owner], [2, 0], 'its card stands aside');
  assert.deepEqual([of('Project 1').open_tasks, of('Project 1').needs_owner], [2, 1], 'this one is still up');
  assert.deepEqual([of('Project 3').open_tasks, of('Project 3').needs_owner], [1 + WAITING, 0]);
  const shown = cost('the Overview', () => overview(db)).brands.flatMap((b) => b.projects);
  assert.ok(shown.length >= PROJECTS);
  for (const p of list) {
    const o = shown.find((x) => x.slug === p.slug);
    if (o) assert.deepEqual([o.open, o.needs], [p.open_tasks, p.needs_owner], `${p.name}: the same on the Overview`);
  }
  cost('the Ask box', () => intakeCatalogue(db));
  cost('the status counts', () => statusCounts(db));

  // The same through the tools agents call.
  const server = await new Promise((r) => {
    const s = createApp({ db, tasks, adapter, mcpToken: 'secret', log: quiet }).listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  for (const name of ['projects_list', 'tags_list']) {
    Object.assign(reads, { tasks: 0, asked: 0 });
    const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }) });
    assert.match(await res.text(), /Project 11/);
    assert.ok(reads.tasks <= 3, `${name}: ${reads.tasks} full task reads`);
  }
});

test('which of some tasks are held in the line is what the whole line says of them', async (t) => {
  const db = openDb(':memory:');
  const asked = [];
  const held = new Set([2, 4]);
  const cooling = new Set([3]);
  const slots = createSlots({ db, holders: () => [99], holding: (id) => (asked.push(id), held.has(id) ? 'Robin is paused' : false), cooling: (id) => cooling.has(id), log: quiet });
  t.after(() => slots.stop());
  writeLimit(db, 1);
  const wait = (task) => slots.acquire(task).catch(() => {});
  for (const id of [1, 2, 3, 4]) wait({ id, ref: `T-${id}`, priority: 'normal' });
  wait({ id: 2, ref: 'T-2', priority: 'high' }); // a second wait of the same task
  const line = new Set(slots.queue().filter((w) => w.held).map((w) => w.taskId));
  assert.deepEqual([...line].sort(), [2, 3, 4]);
  for (const ids of [[1], [2], [3], [1, 4], [1, 2, 3, 4], [7], []]) assert.deepEqual([...slots.heldAmong(ids)].sort(), ids.filter((id) => line.has(id)), `asked of ${ids}`);
  asked.length = 0;
  slots.heldAmong([1, 7]);
  assert.deepEqual(asked, [1], 'no other task in the line is looked at');
});
