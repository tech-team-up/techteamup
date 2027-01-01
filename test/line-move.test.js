import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createSlots, writeLimit } from '../src/slots.js';
import { inboxHtml, needsCard, reviewCard, runsHtml, slotRow, taskRow } from '../src/views.js';
import { quiet, tick } from './helpers.js';

// The owner moves a waiting task up or down the line; the move decides who starts next,
// survives a restart of the app, and crossing a priority takes that priority. Priority shows on
// every open task's row and card, coloured only on the badge and the priority buttons.

function line({ limit = 1, held = [99] } = {}) {
  const db = openDb(':memory:');
  writeLimit(db, limit);
  const holding = new Set(held);
  let clock = 1_000_000;
  const slots = createSlots({ db, holders: () => [...holding], now: () => (clock += 10), log: quiet });
  return { db, slots, holding };
}
function addTask(db, id, priority = 'normal') {
  db.prepare("INSERT OR IGNORE INTO brands (id, key, name) VALUES (1, 'SYS', 'Systems')").run();
  db.prepare("INSERT INTO tasks (id, ref, brand_id, title, status, priority, created_at, updated_at) VALUES (?, ?, 1, ?, 'working', ?, 0, 0)").run(id, `SYS-${id}`, `Task ${id}`, priority);
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
}
const order = (slots) => slots.queue().map((q) => q.taskId);

test('up / down move a waiting task one place, and the move decides which task starts next', async () => {
  const { db, slots, holding } = line();
  const started = [];
  for (const id of [1, 2, 3]) slots.acquire(addTask(db, id)).then((release) => { started.push(id); release(); });
  await tick(5);
  assert.deepEqual(order(slots), [1, 2, 3]);
  assert.equal(slots.moveInLine(3, 'up').position, 2);
  assert.deepEqual(order(slots), [1, 3, 2]);
  slots.moveInLine(3, 'up');
  assert.deepEqual(order(slots), [3, 1, 2]);
  assert.equal(slots.moveInLine(3, 'up'), null, 'already first');
  assert.equal(slots.moveInLine(2, 'down'), null, 'already last');
  slots.moveInLine(1, 'down');
  assert.deepEqual(order(slots), [3, 2, 1]);
  assert.equal(slots.queue()[0].count, 3);
  // A slot frees: the task moved to the top is the one that starts.
  holding.delete(99);
  holding.add(42);
  slots.pump();
  await tick(5);
  assert.deepEqual(started, []);
  holding.clear();
  slots.pump();
  await tick(5);
  assert.equal(started[0], 3);
  slots.stop();
});

test('moving past a task of another priority takes on its priority, so the shown priority matches the order', async () => {
  const { db, slots } = line();
  slots.acquire(addTask(db, 1, 'high')).catch(() => {});
  slots.acquire(addTask(db, 2, 'normal')).catch(() => {});
  slots.acquire(addTask(db, 3, 'low')).catch(() => {});
  await tick(5);
  assert.deepEqual(order(slots), [1, 2, 3]);
  slots.moveInLine(3, 'up');
  assert.deepEqual(order(slots), [1, 3, 2]);
  assert.equal(db.prepare('SELECT priority FROM tasks WHERE id = 3').get().priority, 'normal');
  slots.moveInLine(3, 'up');
  assert.deepEqual(order(slots), [3, 1, 2]);
  assert.equal(db.prepare('SELECT priority FROM tasks WHERE id = 3').get().priority, 'high');
  slots.moveInLine(1, 'down');
  assert.deepEqual(order(slots), [3, 2, 1]);
  assert.equal(db.prepare('SELECT priority FROM tasks WHERE id = 1').get().priority, 'normal');
  slots.stop();
});

test('a moved place is kept through a restart of the app and forgotten once the task goes', async () => {
  const { db, slots } = line();
  for (const id of [1, 2, 3]) slots.acquire(addTask(db, id)).catch(() => {});
  await tick(5);
  slots.moveInLine(3, 'up');
  slots.moveInLine(3, 'up');
  assert.ok(Number.isFinite(db.prepare('SELECT line_key FROM tasks WHERE id = 3').get().line_key));
  slots.stop();
  // The app starts again: the same turns join the line again, in whatever order resume reaches them.
  const holding = new Set([99]);
  let clock = 9_000_000;
  const again = createSlots({ db, holders: () => [...holding], now: () => (clock += 10), log: quiet });
  for (const id of [1, 2, 3]) again.acquire(db.prepare('SELECT * FROM tasks WHERE id = ?').get(id)).catch(() => {});
  await tick(5);
  assert.deepEqual(order(again), [3, 1, 2]);
  holding.clear();
  again.pump();
  await tick(5);
  assert.equal(db.prepare('SELECT line_key FROM tasks WHERE id = 3').get().line_key, null, 'its place is forgotten once it goes');
  again.stop();
});

test('a pause forgets the place; the owner\'s message going instead keeps it', async () => {
  const { db, slots } = line();
  for (const id of [1, 2]) slots.acquire(addTask(db, id)).catch(() => {});
  const c = new AbortController();
  slots.acquire(addTask(db, 3), { signal: c.signal }).catch(() => {});
  await tick(5);
  slots.moveInLine(3, 'up');
  c.abort(Object.assign(new Error('gave way: message'), { name: 'AbortError', owner: true }));
  await tick(5);
  assert.ok(Number.isFinite(db.prepare('SELECT line_key FROM tasks WHERE id = 3').get().line_key));
  const p = new AbortController();
  slots.acquire(db.prepare('SELECT * FROM tasks WHERE id = 3').get(), { signal: p.signal, owner: true }).catch(() => {});
  await tick(5);
  assert.deepEqual(order(slots), [1, 3, 2], 'the owner\'s message waits where the task was moved to');
  p.abort(Object.assign(new Error('gave way: paused'), { name: 'AbortError', paused: true }));
  await tick(5);
  assert.equal(db.prepare('SELECT line_key FROM tasks WHERE id = 3').get().line_key, null);
  slots.stop();
});

test('tasks that joined in the same millisecond (after a restart) still move, both ways', async () => {
  const db = openDb(':memory:');
  writeLimit(db, 1);
  const slots = createSlots({ db, holders: () => [99], now: () => 5_000_000, log: quiet });
  for (const id of [1, 2, 3, 4]) slots.acquire(addTask(db, id)).catch(() => {});
  await tick(5);
  assert.deepEqual(order(slots), [1, 2, 3, 4]);
  slots.moveInLine(2, 'down');
  assert.deepEqual(order(slots), [1, 3, 2, 4]);
  slots.moveInLine(2, 'down');
  assert.deepEqual(order(slots), [1, 3, 4, 2]);
  slots.moveInLine(4, 'up');
  assert.deepEqual(order(slots), [1, 4, 3, 2]);
  slots.moveInLine(4, 'down');
  assert.deepEqual(order(slots), [1, 3, 4, 2]);
  slots.stop();
});

test('the whole arranged order survives a restart, after a move down as well as up', async () => {
  const { db, slots } = line();
  for (const id of [1, 2, 3, 4]) slots.acquire(addTask(db, id)).catch(() => {});
  await tick(5);
  slots.moveInLine(1, 'down');
  slots.moveInLine(1, 'down');
  assert.deepEqual(order(slots), [2, 3, 1, 4]);
  slots.stop();
  let clock = 99_000_000;
  const again = createSlots({ db, holders: () => [99], now: () => (clock += 10), log: quiet });
  // Resume reaches them in another order, and a new task joins too: it goes behind the arranged line.
  for (const id of [4, 1, 3, 2]) again.acquire(db.prepare('SELECT * FROM tasks WHERE id = ?').get(id)).catch(() => {});
  again.acquire(addTask(db, 5)).catch(() => {});
  await tick(5);
  assert.deepEqual(order(again), [2, 3, 1, 4, 5]);
  again.stop();
});

// --- the page ----------------------------------------------------------------------------------

const now = Date.now();
const t = (id, extra = {}) => ({ id, ref: `SYS-${id}`, title: `Task ${id}`, status: 'working', summary: 's', tags: [], updated_at: now, priority: 'normal', ...extra });

test('queued rows carry up / down arrows, disabled at the ends; other rows have none', () => {
  const first = taskRow(t(1), { place: { position: 1, count: 3 } });
  assert.match(first, /^<div class="lrow"[^>]*><a class="row[^"]*is-queued/);
  assert.match(first, /action="\/t\/SYS-1\/line"/);
  assert.match(first, /value="up" aria-label="Move up the line" title="Move up the line" disabled/);
  assert.doesNotMatch(first, /value="down"[^>]*disabled/);
  const last = taskRow(t(3), { place: { position: 3, count: 3 } });
  assert.match(last, /value="down"[^>]*disabled/);
  assert.doesNotMatch(last, /value="up"[^>]*disabled/);
  assert.doesNotMatch(taskRow(t(2), { now: 'doing it' }), /line-move|lrow/);
  const places = new Map([[1, { position: 1, count: 2 }], [3, { position: 2, count: 2 }]]);
  const html = inboxHtml({ groups: { working: [t(1), t(2), t(3)], needs_you: [], waiting: [], done: [], review: [] }, counts: {}, tab: 'working', optionsOf: () => [], nowOf: () => 'x', placeOf: (x) => places.get(x.id) || null });
  assert.equal([...html.matchAll(/class="slotctl line-move"/g)].length, 2);
});

test('priority badge on open rows and cards, coloured by level; none on Done or chat', () => {
  assert.match(taskRow(t(1, { priority: 'high' })), /<span class="prio-b p-high" title="High priority">High<\/span>/);
  assert.match(taskRow(t(1)), /<span class="prio-b p-normal"[^>]*>Normal<\/span>/);
  assert.match(taskRow(t(1, { priority: 'low' })), /prio-b p-low/);
  assert.match(taskRow(t(1, { priority: 'bogus' })), /prio-b p-normal/);
  assert.doesNotMatch(taskRow(t(1, { status: 'done' })), /prio-b/);
  assert.match(needsCard(t(1, { status: 'needs_you', needs: 'Pick', priority: 'high' }), []), /card-top"><span class="card-lead"><span class="prio-b p-high"/);
  assert.match(reviewCard(t(1, { status: 'review', priority: 'low' })), /card-top"><span class="card-lead"><span class="prio-b p-low"/);
  // Colour only on the badge: the row and the card keep their own classes.
  assert.doesNotMatch(taskRow(t(1, { priority: 'high' })), /class="row[^"]*p-high/);
  assert.doesNotMatch(needsCard(t(1, { status: 'needs_you', priority: 'high' }), []), /class="card[^"]*p-high/);
});

test('task page priority buttons carry their level\'s colour class and a dot', () => {
  const html = slotRow(t(1, { priority: 'low' }));
  assert.match(html, /class="seg p-high" name="priority" value="high" aria-pressed="false"><i class="p-dot"/);
  assert.match(html, /class="seg p-low on" name="priority" value="low" aria-pressed="true">/);
});

test('Runs and limits waiting rows have the arrows beside Run now', () => {
  const html = runsHtml({ period: 'today', live: [], used: [], total: { cost: 0, tokens: 0 }, accounts: [], slots: { limit: 1, used: 1, allowance: null, waiting: [
    { ref: 'SYS-1', href: '/t/SYS-1', title: 'A', position: 1, priorityLabel: 'Normal', since: now },
    { ref: 'SYS-2', href: '/t/SYS-2', title: 'B', position: 2, priorityLabel: 'Normal', since: now },
  ] } });
  assert.equal([...html.matchAll(/class="slotctl line-move"/g)].length, 2);
  assert.match(html, /action="\/t\/SYS-2\/line"[^]*value="down"[^>]*disabled/);
});
