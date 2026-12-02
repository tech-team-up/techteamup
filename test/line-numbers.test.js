import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, listTasks } from '../src/db.js';
import { createSlots, writeLimit } from '../src/slots.js';
import { inboxHtml } from '../src/views.js';
import { quiet, tick } from './helpers.js';

// The In line numbers on the Working tab must match what is shown. A task waiting in line
// whose status is not Working (here Done: the owner wrote to it and its turn waits for a slot) used
// to hold 1st place unseen, so the visible list began at "2nd in line". The list now draws from the
// line itself, and when the first one starts the rest renumber from 1st.

function addTask(db, id, status = 'working') {
  db.prepare("INSERT OR IGNORE INTO brands (id, key, name) VALUES (1, 'SYS', 'Systems')").run();
  db.prepare("INSERT INTO tasks (id, ref, brand_id, title, status, priority, created_at, updated_at) VALUES (?, ?, 1, ?, ?, 'normal', 0, 0)").run(id, `SYS-${id}`, `Task ${id}`, status);
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
}

// The Working tab as the server renders it (src/server.js inbox()).
function workingTab(db, slots) {
  const line = new Map(slots.queue().map((w) => [w.taskId, w]));
  const placeOf = (t) => line.get(t.id) || null;
  const ids = slots.queue().filter((w) => !w.routine).map((w) => w.taskId);
  const lineTasks = ids.length ? listTasks(db, { ids, limit: ids.length }) : [];
  const working = listTasks(db, { status: 'working' });
  const html = inboxHtml({ groups: { working, needs_you: [], waiting: [], done: listTasks(db, { status: 'done' }), review: [] }, counts: { working: working.length }, tab: 'working', optionsOf: () => [], nowOf: () => null, placeOf, lineTasks });
  const panel = html.slice(html.indexOf('data-panel="working"'), html.indexOf('data-panel="waiting"'));
  const lineHtml = panel.slice(panel.indexOf('line-rows'));
  return {
    refs: [...lineHtml.matchAll(/data-task="(SYS-\d+)"/g)].map((m) => m[1]),
    badges: [...lineHtml.matchAll(/<span class="line-pos[^"]*"[^>]*>(\d+)<\/span>/g)].map((m) => Number(m[1])),
    lines: [...lineHtml.matchAll(/<span class="row-line queued">([^<·]+)/g)].map((m) => m[1].trim()),
  };
}

test('every task in line shows, numbered from 1st, and the rest renumber when the first starts', async () => {
  const db = openDb(':memory:');
  writeLimit(db, 1);
  const holding = new Set([99]);
  let clock = 1_000_000;
  const slots = createSlots({ db, holders: () => [...holding], now: () => (clock += 10), log: quiet });
  const started = [];
  const join = (task) => slots.acquire(task).then((release) => { started.push(task.id); holding.add(task.id); release(); }).catch(() => {});
  join(addTask(db, 1, 'done'));
  join(addTask(db, 2));
  join(addTask(db, 3));
  join(addTask(db, 4));
  await tick(5);

  let tab = workingTab(db, slots);
  assert.deepEqual(tab.refs, ['SYS-1', 'SYS-2', 'SYS-3', 'SYS-4'], 'the Done task in 1st place is shown');
  assert.deepEqual(tab.badges, [1, 2, 3, 4]);
  assert.deepEqual(tab.lines, ['Next to run', '2nd in line', '3rd in line', '4th in line']);

  // The running task finishes: the first in line starts, the rest move up to 1st, 2nd, 3rd.
  holding.delete(99);
  slots.pump();
  await tick(5);
  assert.deepEqual(started, [1]);
  tab = workingTab(db, slots);
  assert.deepEqual(tab.refs, ['SYS-2', 'SYS-3', 'SYS-4']);
  assert.deepEqual(tab.badges, [1, 2, 3]);
  assert.deepEqual(tab.lines, ['Next to run', '2nd in line', '3rd in line']);

  // Run now on the last one: it leaves the line and the others keep 1st and 2nd.
  slots.runNow(4);
  await tick(5);
  tab = workingTab(db, slots);
  assert.deepEqual(tab.refs, ['SYS-2', 'SYS-3']);
  assert.deepEqual(tab.badges, [1, 2]);
  slots.stop();
});

test('listTasks ids: only those tasks, still within the tags; none asked gives none', () => {
  const db = openDb(':memory:');
  for (const id of [1, 2, 3]) addTask(db, id, id === 2 ? 'done' : 'working');
  assert.deepEqual(listTasks(db, { ids: [2, 3] }).map((t) => t.id).sort(), [2, 3]);
  assert.deepEqual(listTasks(db, { ids: [] }), []);
  assert.equal(listTasks(db, {}).length, 3);
});
