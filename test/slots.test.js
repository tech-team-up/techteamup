import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, importSeed, openDb } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { createSlots, allowance, readLimit, writeLimit, DEFAULT_LIMIT } from '../src/slots.js';
import { dueReason, NEVER_STARTED_MS } from '../src/stale.js';
import { limitsHtml, runsHtml, slotRow } from '../src/views.js';
import { fakeAgent, quiet, seed, settling, tick, until } from './helpers.js';

// --- the line itself ------------------------------------------------------------------------

function line({ limit = 2, held = [], usage = null } = {}) {
  const db = openDb(':memory:');
  if (limit !== DEFAULT_LIMIT) writeLimit(db, limit);
  const holding = new Set(held);
  const slots = createSlots({ db, holders: () => [...holding], usage: () => usage, log: quiet });
  return { db, slots, holding };
}
const task = (id, priority = 'normal') => ({ id, ref: `T-${id}`, priority });

test('the limit defaults to 6, is kept, and only takes whole numbers from 1 to 25', () => {
  const db = openDb(':memory:');
  assert.equal(readLimit(db), 6);
  assert.equal(writeLimit(db, 3), 3);
  assert.equal(readLimit(db), 3);
  for (const bad of [0, 26, 2.5, 'x']) assert.throws(() => writeLimit(db, bad), /whole number from 1 to 25/);
  assert.equal(readLimit(db), 3);
  writeLimit(db, 25);
  assert.equal(readLimit(db), 25);
  // The page's + stops at the same number.
  const row = (limit) => limitsHtml({ limit, used: 1, helpers: 0, routineLimit: 0 });
  assert.match(row(24), /value="25" aria-label="One more agents at once">/);
  assert.match(row(25), /aria-label="One more agents at once" disabled/);
});

test('free slots let a task straight through; a full house makes it wait until a slot frees', async () => {
  const { slots, holding } = line({ limit: 2, held: [1, 2] });
  let went = false;
  let waited = false;
  const p = slots.acquire(task(3), { onWait: () => (waited = true) }).then((release) => {
    went = true;
    return release;
  });
  await tick(10);
  assert.equal(waited, true);
  assert.equal(went, false);
  assert.deepEqual(slots.queue().map((q) => [q.taskId, q.position]), [[3, 1]]);
  holding.delete(1);
  slots.pump();
  const release = await p;
  assert.equal(went, true);
  assert.deepEqual(slots.queue(), []);
  release();
});

test('a task already holding a slot never waits for its own next turn', async () => {
  const { slots } = line({ limit: 1, held: [7] });
  const release = await slots.acquire(task(7));
  assert.equal(typeof release, 'function');
});

test('order: high before normal before low, then the owner\'s own words, then longest waiting', async () => {
  const { slots, holding } = line({ limit: 1, held: [99] });
  const order = [];
  const releases = {};
  const go = (t, opts = {}) => slots.acquire(t, opts).then((r) => {
    order.push(t.id);
    releases[t.id] = r;
  });
  const waits = [go(task(1, 'low'), { owner: true }), go(task(2)), go(task(3), { owner: true }), go(task(4, 'high'))];
  await tick(10);
  assert.deepEqual(slots.queue().map((q) => q.taskId), [4, 3, 2, 1]);
  holding.delete(99);
  slots.pump();
  for (let i = 0; i < 4; i++) {
    await until(() => order.length === i + 1);
    assert.equal(slots.queue().length, 3 - i, 'one at a time: the limit is 1');
    releases[order[i]](); // its run ended without holding: the next goes
  }
  await Promise.all(waits);
  assert.deepEqual(order, [4, 3, 2, 1]);
});

test('Run now lets a waiting task through whatever the limit; a priority change moves it in line', async () => {
  const { slots } = line({ limit: 1, held: [99] });
  const a = slots.acquire(task(1));
  const b = slots.acquire(task(2));
  await tick(5);
  assert.deepEqual(slots.queue().map((q) => q.taskId), [1, 2]);
  slots.reprioritise(2, 'high');
  assert.deepEqual(slots.queue().map((q) => q.taskId), [2, 1]);
  assert.equal(slots.runNow(1), true);
  (await a)();
  assert.deepEqual(slots.queue().map((q) => q.taskId), [2]);
  assert.equal(slots.runNow(5), false);
  slots.stop();
  await assert.rejects(b, { name: 'AbortError' });
});

test('background starts (reviews) never wait: busy at once when no slot is free', async () => {
  const { slots } = line({ limit: 1, held: [99] });
  await assert.rejects(slots.acquire(task(1), { background: true }), (e) => e.busy && e.status === 429);
  assert.deepEqual(slots.queue(), []);
});

test('a stopped wait (the owner\'s message went instead, a pause) leaves the line', async () => {
  const { slots } = line({ limit: 1, held: [99] });
  const ac = new AbortController();
  const p = slots.acquire(task(1), { signal: ac.signal });
  await tick(5);
  assert.equal(slots.queue().length, 1);
  ac.abort();
  await assert.rejects(p);
  assert.equal(slots.queue().length, 0);
});

test('Claude allowance: low when no Claude account is free, or the last free one has under a fifth left', () => {
  const acct = (state, session, week, next = false) => ({ claude: true, state, next, session: { remaining: session }, week: { remaining: week } });
  assert.equal(allowance(null), null);
  assert.deepEqual(allowance({ accounts: [acct('limit reached', 100, 0), acct(null, 69, 92, true)] }), { total: 2, free: 1, left: 69, pool: null, low: false, out: false });
  assert.equal(allowance({ accounts: [acct('limit reached', 0, 0), acct('limit reached', 0, 0)] }).out, true);
  assert.equal(allowance({ accounts: [acct('limit reached', 100, 0), acct(null, 19, 92, true)] }).low, true);
  assert.equal(allowance({ accounts: [acct(null, 10, 92), acct(null, 50, 92, true)] }).low, false);
  assert.equal(allowance({ accounts: [acct('limit reached', 0, 0)] }).low, true);
  assert.equal(allowance({ accounts: [{ claude: false, state: null }] }), null);
});

test('approved fallback: low Claude allowance does not hold low priority', async () => {
  const usage = { accounts: [{ claude: true, state: null, next: true, week: { remaining: 1 } }] };
  const { slots } = line({ limit: 3, usage });
  (await slots.acquire(task(2, 'low')))();
  assert.deepEqual(slots.queue(), []);
});

test('approved fallback: Claude exhaustion never holds any priority or an existing task next turn', async () => {
  const db = openDb(':memory:'); writeLimit(db, 6);
  const slots = createSlots({ db, holders: () => [7], usage: () => ({ accounts: [{ claude: true, state: 'limit reached' }] }), log: quiet });
  for (const t of [task(1, 'high'), task(2), task(3, 'low'), task(7)]) {
    (await slots.acquire(t))();
  }
  assert.deepEqual(slots.queue(), []);
  (await slots.acquire(task(9), { background: true }))();
});

test('approved fallback: unknown usage and routines retain normal slot admission', async () => {
  const { slots } = line({ limit: 3, usage: null });
  (await slots.acquire(task(5)))();
  (await slots.acquire({ id: 'routine:x', ref: null, priority: 'normal' }, { meta: { sessionId: 'x' } }))();
});

test('approved fallback: task service starts original work despite every Claude account being capped', async (t) => {
  const db = openDb(':memory:'); importSeed(db, seed); writeLimit(db, 6);
  const adapter = fakeAgent();
  const usage = { accounts: [{ claude: true, state: 'limit reached', week: { remaining: 0 } }] };
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn: true, usage: () => usage }));
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Fallback works', brief: 'Do one' });
  await until(() => adapter.runs.length === 1);
  assert.equal(adapter.runs[0].input, 'Do one');
  assert.notEqual(tasks.currentStep(getTask(db, 'SC-1').id), 'Waiting for a free Claude account');
});

// --- through the task service ---------------------------------------------------------------

function service({ limit = 1 } = {}) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  writeLimit(db, limit);
  const adapter = fakeAgent();
  adapter.stopRun = async (id) => {
    adapter.status[id] = { status: 'cancelled' };
    return { run_id: id, status: 'stopping' };
  };
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn: true }));
  return { db, adapter, tasks };
}
const end = (h, id) => (h.status[id] = { status: 'completed' });

test('with the limit reached a new task waits in line, shows where it is, is not reviewed as stalled, and starts when a slot frees', async (t) => {
  const { db, adapter, tasks } = service({ limit: 1 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'First', brief: 'Do one' });
  assert.equal(adapter.runs.length, 1);
  await tasks.create({ brand: 'SC', title: 'Second', brief: 'Do two' });
  await tick(30);
  assert.equal(adapter.runs.length, 1, 'the second waits for a slot');
  const second = getTask(db, 'SC-2');
  assert.ok(second.slot_wait_since);
  assert.equal(tasks.currentStep(second.id), 'Waiting for a free slot (1st in line)');
  assert.deepEqual(tasks.publicTask(second).waiting_for_slot.position, 1);
  // Not "never started": a turn waiting for a slot is work going on.
  assert.equal(dueReason(db, second, { now: Date.now() + 3600_000 }), null);
  end(adapter, 'run_1');
  await until(() => adapter.runs.length === 2);
  assert.equal(adapter.runs[1].sessionId, getTask(db, 'SC-2').session_id);
  assert.equal(getTask(db, 'SC-2').slot_wait_since, null);
});

test('a task whose helpers are still running holds its slot; its own results turn goes straight away', async (t) => {
  const { db, adapter, tasks } = service({ limit: 1 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'With helpers', brief: 'Fan out' });
  const a = getTask(db, 'SC-1');
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at) VALUES (?, 1, 'hermes_subagent', 'c1', 'Helper', '', 'running', ?, ?)").run(a.id, Date.now(), Date.now());
  end(adapter, 'run_1');
  await until(() => db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_1'").get().status === 'completed');
  await tasks.create({ brand: 'SC', title: 'Other', brief: 'Wait please' });
  await tick(30);
  const before = adapter.runs.length;
  assert.equal(adapter.runs.filter((r) => r.input === 'Wait please').length, 0, 'the other task waits: helpers hold the slot');
  await tasks.startRun(getTask(db, 'SC-1'), 'results', 'results came back');
  assert.equal(adapter.runs.length, before + 1, 'its own turn needs no new slot');
});

test('High priority jumps the line; Run now starts a waiting task at once', async (t) => {
  const { db, adapter, tasks } = service({ limit: 1 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Busy', brief: 'b' });
  await tasks.create({ brand: 'SC', title: 'Normal one', brief: 'n' });
  await tasks.create({ brand: 'SC', title: 'Urgent one', brief: 'u' });
  await tick(20);
  tasks.setPriority('SC-3', 'high');
  assert.deepEqual(tasks.slots.queue().map((q) => q.ref), ['SC-3', 'SC-2']);
  assert.equal(tasks.publicTask(getTask(db, 'SC-3')).priority, 'high');
  assert.throws(() => tasks.setPriority('SC-3', 'asap'), /one of high, normal, low/);
  assert.equal(tasks.runNow('SC-2').let_through, true);
  await until(() => adapter.runs.some((r) => r.input === 'n'));
  // Run now went over the limit: the urgent one still waits until slots are back under it.
  end(adapter, 'run_1');
  await tick(40);
  assert.equal(adapter.runs.some((r) => r.input === 'u'), false);
  end(adapter, adapter.runs.find((r) => r.input === 'n').id);
  await until(() => adapter.runs.some((r) => r.input === 'u'));
});

test('Delay on a running task keeps its thread: the turn stops, and at the time it carries on in the same session', async (t) => {
  const { db, adapter, tasks } = service({ limit: 3 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Long job', brief: 'Work for a while' });
  const sid = getTask(db, 'SC-1').session_id;
  const until1 = new Date(Date.now() + 120_000).toISOString();
  tasks.pause('SC-1', { until: until1, note: 'pick this up later' });
  await until(() => adapter.status.run_1.status === 'cancelled', 3000);
  // The stop-only turn (it stops helpers and workers) goes in the same session, then ends.
  await until(() => adapter.runs.length === 2, 5000);
  assert.equal(adapter.runs[1].sessionId, sid);
  assert.match(String(adapter.runs[1].input), /STOP ALL WORK ON THIS TASK NOW/);
  end(adapter, 'run_2');
  await until(() => db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_2'").get()?.status === 'completed', 3000);
  assert.equal(getTask(db, 'SC-1').session_id, sid, 'same session (thread) after the pause');
  const n = await tasks.wakePaused(Date.now() + 121_000);
  assert.equal(n, 1);
  await until(() => adapter.runs.some((r) => /Resumed: The delay .* has ended/.test(typeof r.input === 'string' ? r.input : '')), 3000);
  const resumed = adapter.runs.find((r) => /Resumed:/.test(String(r.input)));
  assert.equal(resumed.sessionId, sid, 'the carry-on turn goes into the same session');
  assert.equal(getTask(db, 'SC-1').session_id, sid);
});

// --- what the owner sees ---------------------------------------------------------------------

test('task page: priority buttons with the current one marked; waiting line with Run now', () => {
  const t = { ref: 'SC-2', status: 'working', priority: 'high' };
  const idle = slotRow(t);
  assert.match(idle, /aria-pressed="true"><i class="p-dot" aria-hidden="true"><\/i>High</);
  assert.doesNotMatch(idle, /Run now/);
  const waiting = slotRow(t, { position: 2, held: false });
  assert.match(waiting, /Waiting for a free slot, 2nd in line/);
  assert.match(waiting, /action="\/t\/SC-2\/run-now"/);
  assert.equal(slotRow({ ...t, status: 'done' }), '');
});

test('Runs and limits: slots in use of the limit, the Claude line and who is waiting', () => {
  const html = runsHtml({
    period: 'today',
    live: [],
    used: [],
    accounts: [],
    total: { cost: 0, tokens: 0 },
    slots: { limit: 6, used: 6, allowance: { total: 4, free: 1, left: 69, low: false }, waiting: [{ ref: 'SC-9', title: 'Wait here', href: '/t/SC-9', position: 1, priorityLabel: 'High', owner: true, since: Date.now() - 60_000, cost: 1.5, held: false }] },
  });
  assert.match(html, /<b>6 of 6<\/b> run slots in use/);
  assert.match(html, /Agents at once<\/h3>.*?<span class="seg on" aria-label="agents at once">6<\/span>/s);
  assert.match(html, /<span class="hu-k">Claude<\/span><span class="hu-v">1 of 4 accounts free, 69% left on the one in use<\/span>/, 'the Claude reading sits in the live usage list');
  assert.match(html, /Waiting for a slot/);
  // A low reading is shown, never described as holding anything (usage never holds a start).
  const low = runsHtml({ period: 'today', live: [], used: [], accounts: [], total: { cost: 0, tokens: 0 }, slots: { limit: 6, used: 6, allowance: { total: 4, free: 0, left: 0, low: true, out: true }, waiting: [{ ref: 'SC-9', title: 'Wait here', href: '/t/SC-9', position: 1, priorityLabel: 'Low', since: Date.now(), cost: 0, held: false }] } });
  assert.match(low, /<span class="hu-k">Claude<\/span><span class="hu-v">0 of 4 accounts free<\/span>/);
  assert.doesNotMatch(low, /held|Held|allowance low/);
  assert.match(html.replace(/<[^>]+>/g, ''), /1st in line · High priority · your request/);
  assert.match(html, /action="\/t\/SC-9\/run-now"/);
});

test('a scheduled check running for a task, or a worker left on a Done task, holds no slot', async (t) => {
  const { db, adapter, tasks } = service({ limit: 1 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Routine owner', brief: 'r', start: false });
  await tasks.create({ brand: 'SC', title: 'Finished one', brief: 'f', start: false });
  const r = getTask(db, 'SC-1');
  const f = getTask(db, 'SC-2');
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(f.id);
  const w = db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at) VALUES (?, ?, ?, ?, 'w', '', 'running', ?, ?)");
  w.run(r.id, 1, 'cron_job', 'job1', Date.now(), Date.now());
  w.run(f.id, 1, 'process', '123', Date.now(), Date.now());
  assert.equal(tasks.slots.status().used, 0);
  await tasks.create({ brand: 'SC', title: 'New', brief: 'goes now' });
  assert.ok(adapter.runs.some((x) => x.input === 'goes now'));
});

// A send timer must not take up a work slot something else could be using:
// a slot is agent capacity. A sleep-loop watcher could otherwise hold one for days while real work queued.
test('a plain background script holds no slot; a process carrying a Hermes run does', async (t) => {
  const { db, adapter, tasks } = service({ limit: 1 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Timed sends', brief: 't', start: false });
  const s1 = getTask(db, 'SC-1');
  const w = db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at, run_session, run_sessions) VALUES (?, ?, 'process', ?, 'w', '', 'running', ?, ?, ?, ?)");
  w.run(s1.id, 1, '123', Date.now(), Date.now(), null, '[]');
  w.run(s1.id, 2, '124', Date.now(), Date.now(), null, null);
  assert.equal(tasks.slots.status().used, 0);
  await tasks.create({ brand: 'SC', title: 'Owner work', brief: 'goes now' });
  assert.ok(adapter.runs.some((x) => x.input === 'goes now'));

  const { db: db2, tasks: tasks2 } = service({ limit: 1 });
  t.after(() => tasks2.stop());
  await tasks2.create({ brand: 'SC', title: 'Agent lane', brief: 'a', start: false });
  const a = getTask(db2, 'SC-1');
  const w2 = db2.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at, run_session, run_sessions) VALUES (?, ?, 'process', ?, 'w', '', 'running', ?, ?, ?, ?)");
  w2.run(a.id, 1, '200', Date.now(), Date.now(), '20261123_100000_abcdef', null);
  assert.equal(tasks2.slots.status().used, 1);
  db2.prepare("UPDATE workers SET run_session = NULL, run_sessions = '[\"20261123_100000_abcdef\"]' WHERE task_id = ?").run(a.id);
  assert.equal(tasks2.slots.status().used, 1);
});

// A task filed with start=false and never started is given its first
// turn by the review sweep. As a review it was turned away while every slot was busy, so it sat unstarted.
test('work filed but never started waits in the line for a slot instead of being turned away like a review', async (t) => {
  const { db, adapter, tasks } = service({ limit: 1 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Busy', brief: 'holds the only slot' });
  await until(() => adapter.runs.some((x) => x.input === 'holds the only slot'));
  await tasks.create({ brand: 'SC', title: 'Filed for later', brief: 'hide the reviewer jobs', start: false });
  const f = getTask(db, 'SC-2');
  db.prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run(Date.now() - NEVER_STARTED_MS - 1000, f.id);
  assert.equal(dueReason(db, getTask(db, 'SC-2'))?.code, 'never_started');
  const r = await tasks.review('SC-2');
  assert.notEqual(r, 'busy');
  await until(() => getTask(db, 'SC-2').slot_wait_since);
  assert.ok(!adapter.runs.some((x) => x.input === 'hide the reviewer jobs'), 'it waits, it is not started past the limit');
  adapter.runs.forEach((x) => (adapter.status[x.id] = { status: 'completed' }));
  await until(() => adapter.runs.some((x) => x.input === 'hide the reviewer jobs'), 5000);
});

test("each running helper agent takes a slot of its own, so a task with helpers fills the line", async () => {
  const db = openDb(":memory:");
  writeLimit(db, 4);
  const holding = new Set([1]);
  let helpers = 3; // task 1 runs its turn plus three helpers: four agents
  const slots = createSlots({ db, holders: () => [...holding], helpers: () => helpers, log: quiet });
  assert.equal(slots.status().used, 4);
  let went = false;
  const p = slots.acquire(task(2)).then((release) => { went = true; return release; });
  await tick(10);
  assert.equal(went, false, "a new task waits while helpers fill the limit");
  helpers = 1;
  slots.pump();
  const release = await p;
  assert.equal(went, true, "it goes once helpers finish");
  release();
});

// The Inbox asks each working row's place in line (its Now line), and task_list asks it per
// task. Building the whole line for each ask read every wait's hold (a full task read each) once per
// row: 50 rows x 17 waits froze the app for a second on every Inbox refresh.
test('a task\'s place in line asks only its own hold, and matches its entry in the whole line', async () => {
  const db = openDb(':memory:');
  writeLimit(db, 1);
  const asked = [];
  const holding = (id) => {
    asked.push(id);
    return id === 4 ? 'Ana is paused' : id === 6;
  };
  const slots = createSlots({ db, holders: () => [99], holding, log: quiet });
  const waits = [];
  for (let id = 1; id <= 12; id++) waits.push(slots.acquire(task(id, id === 9 ? 'high' : 'normal')).catch(() => {}));
  await tick(10);
  const line = slots.queue();
  assert.equal(line.length, 12);
  for (const q of line) {
    asked.length = 0;
    assert.deepEqual(slots.placeOf(q.taskId), q);
    assert.deepEqual(asked, [q.taskId], `placeOf(${q.taskId}) asks only its own hold`);
  }
  asked.length = 0;
  assert.equal(slots.placeOf(1234), null);
  assert.deepEqual(asked, []);
  assert.equal(slots.placeOf(9).position, 1);
  assert.equal(slots.placeOf(4).heldBy, 'Ana is paused');
  assert.equal(slots.placeOf(6).allHeld, true);
  assert.equal(slots.placeOf(12).count, 12);
});

// --- whose work it is -----------------------------------------------------------------------

// Eight tasks that jobs had filed by themselves once went ahead of a task of the owner's that had
// waited 57 minutes for its helpers' results, because every first turn counted as the owner's words.
test("a task filed with nobody's words waits its turn; one with the owner's request goes ahead of the app's work", async (t) => {
  const { db, adapter, tasks } = service({ limit: 1 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Busy', brief: 'busy' });
  await tasks.create({ brand: 'SC', title: 'Results back', brief: 'r', start: false });
  tasks.startRun(getTask(db, 'SC-2'), 'results', 'results came back').catch(() => {}); // still in line when the test ends
  await until(() => tasks.slots.queue().length === 1);
  await tick(5);
  await tasks.create({ brand: 'SC', title: 'Filed by a job', brief: 'found by a monitor' });
  await tasks.create({ brand: 'SC', title: 'Asked for', brief: 'asked', request: 'Please do this' });
  await until(() => tasks.slots.queue().length === 3);
  assert.deepEqual(tasks.slots.queue().map((q) => [q.ref, q.owner]), [['SC-4', true], ['SC-2', false], ['SC-3', false]]);
  end(adapter, 'run_1');
  await until(() => adapter.runs.length === 2);
  assert.equal(adapter.runs[1].input, 'asked');
});

test("a routine's note waits in line when the limit is reached, notes that wait go together, and the owner's message takes them along at once", async (t) => {
  const { adapter, tasks } = service({ limit: 1 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Busy', brief: 'busy' });
  await tasks.create({ brand: 'SC', title: 'Gets notes', brief: 'n', start: false });
  await tasks.note('SC-2', 'First finding.', { source: 'Inbox routine' });
  await tasks.note('SC-2', 'Second finding.', { source: 'Inbox routine' });
  await tick(30);
  assert.equal(adapter.runs.length, 1, 'the notes did not go past the limit');
  assert.deepEqual(tasks.slots.queue().map((q) => [q.ref, q.owner]), [['SC-2', false]]);
  await tasks.message('SC-2', 'What did it find?');
  await until(() => adapter.runs.length === 2);
  const said = String(adapter.runs[1].input);
  for (const words of ['First finding.', 'Second finding.', 'What did it find?']) assert.ok(said.includes(words), words);
  assert.deepEqual(tasks.slots.queue(), []);
  await tick(30);
  assert.equal(adapter.runs.length, 2, 'nothing is sent twice');
});

test('pausing a task whose note waits in line takes it out of the line; the note is kept for when it carries on', async (t) => {
  const { db, adapter, tasks } = service({ limit: 1 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Busy', brief: 'busy' });
  await tasks.create({ brand: 'SC', title: 'Gets notes', brief: 'n', start: false });
  await tasks.note('SC-2', 'A finding.', { source: 'Inbox routine' });
  await until(() => tasks.slots.queue().length === 1);
  tasks.pause('SC-2');
  await until(() => tasks.slots.queue().length === 0);
  assert.equal(adapter.runs.filter((r) => String(r.input).includes('A finding.')).length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM queued').get().n, 1);
});
