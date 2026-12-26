import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importSeed, openDb } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { createApp } from '../src/server.js';
import { createAuth } from '../src/auth.js';
import { createSlots, routineKey, writeLimit, writeRoutineLimit, readRoutineLimit, DEFAULT_ROUTINE_LIMIT, ROUTINE_LEASE_MS, ROUTINE_POLL_MS } from '../src/slots.js';
import { runsHtml } from '../src/views.js';
import { createStallWatch } from '../src/stall.js';
import { fakeAgent, quiet, seed, settling, tick, until } from './helpers.js';
import { jobIdFromSession } from '../src/agents/hermes/index.js';

// Routine runs in the line for run slots.

const SID = (n) => `cron_abc12${n}_20261029_1405${String(n).padStart(2, '0')}`;
const meta = (n, extra = {}) => ({ sessionId: SID(n), jobId: `abc12${n}`, typeId: n, title: `Routine ${n}`, href: `/type/${n}`, ...extra });

function line({ limit = 2, held = [], routines = null } = {}) {
  const db = openDb(':memory:');
  writeLimit(db, limit);
  writeRoutineLimit(db, routines ?? limit);
  const holding = new Set(held);
  let clock = 1_000_000;
  const slots = createSlots({ db, holders: () => [...holding], log: quiet, now: () => clock });
  return { db, slots, holding, advance: (ms) => (clock += ms) };
}
const task = (id, priority = 'normal') => ({ id, ref: `T-${id}`, priority });

test('a routine run with a free slot goes straight through and then holds that slot', async () => {
  const { slots } = line({ limit: 2, held: [1] });
  const r = slots.routineAsk(meta(1));
  assert.equal(await r.wait, true);
  assert.equal(slots.routineHeld(r.key), true);
  assert.equal(slots.status().used, 2, 'the task and the routine run');
  let went = false;
  const p = slots.acquire(task(2)).then((release) => ((went = true), release));
  await tick(5);
  assert.equal(went, false, 'the routine run uses the last slot, so the task waits');
  assert.equal(slots.routineEnd(SID(1)), true);
  (await p)();
  assert.equal(went, true, 'the routine run ending frees its slot for the line');
});

test('with every slot taken by tasks a routine run under the routine number still goes; waiting tasks keep their order', async () => {
  const { slots, holding } = line({ limit: 2, routines: 1, held: [98, 99] });
  const r = slots.routineAsk(meta(1));
  assert.equal(await r.wait, true, 'its kept slot, whatever the tasks hold');
  assert.equal(slots.status().used, 3);
  const order = [];
  const a = slots.acquire(task(1)).then((rel) => (order.push('task 1 (carry-on)'), rel));
  await tick(2);
  const b = slots.acquire(task(2), { owner: true }).then((rel) => (order.push('task 2 (owner)'), rel));
  await tick(2);
  assert.deepEqual(slots.queue().map((w) => w.taskId), [2, 1], "the owner's words first, then whoever waited longest");
  holding.delete(98);
  holding.delete(99);
  slots.pump();
  await until(() => order.length === 1);
  holding.add(2);
  (await b)();
  await tick(2);
  assert.deepEqual(order, ['task 2 (owner)'], 'the routine keeps its slot, so one task fits');
  slots.routineEnd(SID(1));
  (await a)();
  assert.deepEqual(order, ['task 2 (owner)', 'task 1 (carry-on)']);
});

test('asking again while waiting keeps one place in line; Run now lets a routine run through', async () => {
  const { slots } = line({ limit: 1, routines: 1 });
  assert.equal(await slots.routineAsk(meta(9)).wait, true);
  const r1 = slots.routineAsk(meta(1));
  const r2 = slots.routineAsk(meta(1));
  assert.equal(r1.wait, r2.wait);
  assert.equal(slots.queue().length, 1);
  assert.equal(slots.runNow(r1.key), true);
  assert.equal(await r1.wait, true);
  assert.equal(slots.status().used, 2, 'let through past the limit, as the owner asked');
});

test('a wait that stops polling leaves the line; a hold that stops beating frees its slot', async () => {
  const { slots, advance } = line({ limit: 1, routines: 1 });
  assert.equal(await slots.routineAsk(meta(9)).wait, true);
  slots.routineBeat(meta(9));
  const r = slots.routineAsk(meta(1));
  advance(ROUTINE_POLL_MS + 1);
  slots.routineBeat(meta(9));
  slots.expireRoutines();
  assert.equal(await r.wait, false);
  assert.deepEqual(slots.queue(), []);

  const { slots: s2, advance: adv2 } = line({ limit: 1 });
  const h = s2.routineAsk(meta(2));
  assert.equal(await h.wait, true);
  adv2(ROUTINE_LEASE_MS - 1000);
  s2.routineBeat(meta(2));
  adv2(ROUTINE_LEASE_MS - 1000);
  s2.expireRoutines();
  assert.equal(s2.routineHeld(h.key), true, 'beating keeps the slot');
  adv2(ROUTINE_LEASE_MS + 1);
  s2.expireRoutines();
  assert.equal(s2.routineHeld(h.key), false, 'silence frees it');
  assert.equal(s2.status().used, 0);
});

test('a beat from a run the app does not know (the app restarted) takes its slot back', () => {
  const { slots } = line({ limit: 3 });
  assert.deepEqual(slots.routineBeat(meta(4)), { admitted: true });
  assert.equal(slots.status().used, 1);
  assert.equal(slots.status().routines[0].title, 'Routine 4');
});

test('Runs and limits shows a waiting routine run with its name, page and its own Run now', () => {
  const html = runsHtml({
    period: 'today',
    slots: { limit: 1, used: 1, allowance: null, waiting: [{ kind: 'routine', title: 'Inbox routine', href: '/type/7', position: 1, priorityLabel: 'Normal', since: Date.now(), cost: 0, runNow: '/runs/routine/cron_a_20261029_140500/run-now' }] },
    live: [],
    used: [],
    accounts: [],
    total: { cost: 0, tokens: 0 },
  });
  assert.match(html, /<b>1 of 1<\/b> run slots in use/);
  assert.match(html, /Inbox routine/);
  assert.match(html, /href="\/type\/7"/);
  assert.match(html.replace(/<[^>]+>/g, ''), /1st in line · Routine run · Normal priority/);
  assert.match(html, /action="\/runs\/routine\/cron_a_20261029_140500\/run-now"/);
});

// --- over HTTP, as the Hermes plugin asks ------------------------------------------------------

async function serve(t, { limit = 1, stalls = null } = {}) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  writeLimit(db, limit);
  db.prepare("INSERT INTO task_types (name, cron_job_id) VALUES ('Inbox routine', 'c0ffee12ab34')").run();
  // Hermes, as the plugin's caller: its older run ids name their job (cron_<job>_<date>_<time>).
  const adapter = { ...fakeAgent(), jobOfSession: jobIdFromSession };
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn: true }));
  const auth = createAuth({ db, log: quiet, delayMs: 5 });
  const app = createApp({ db, tasks, adapter, auth, mcpToken: 'secret', log: quiet, stalls });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.slots?.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, token = 'secret') =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  return { db, tasks, base, post };
}

test('POST /api/slots/routine: bearer only, admits at once when free, else answers with the place in line', async (t) => {
  const { tasks, post } = await serve(t, { limit: 1 });
  const sid = 'cron_c0ffee12ab34_20261029_140501';
  assert.equal((await post('/api/slots/routine', { session_id: sid }, null)).status, 401);
  assert.equal((await post('/api/slots/routine', { session_id: sid }, 'wrong')).status, 401);
  assert.equal((await post('/api/slots/routine', { session_id: 'a b' })).status, 400);
  assert.equal((await post('/api/slots/routine', { session_id: 'local-5adcd2babf4df3769dab86ef5c' })).status, 400, 'a local- id needs its job id');

  const first = await (await post('/api/slots/routine', { session_id: sid, job_id: 'c0ffee12ab34' })).json();
  assert.equal(first.admitted, true);
  assert.equal(first.used, 1);

  const sid2 = 'cron_c0ffee12ab34_20261029_143001';
  const t0 = Date.now();
  const second = await (await post('/api/slots/routine', { session_id: sid2, wait_s: 0.3 })).json();
  assert.ok(Date.now() - t0 >= 250, 'it waits up to wait_s for a slot');
  assert.deepEqual([second.admitted, second.position], [false, 1]);
  assert.equal(tasks.slots.queue()[0].routine.title, 'Inbox routine', "named after the app's routine");
  assert.equal(tasks.slots.queue()[0].routine.href.startsWith('/routines/'), true);

  // The first run ends while the second is asking: it is let through within the same request.
  const asking = post('/api/slots/routine', { session_id: sid2, wait_s: 5 }).then((r) => r.json());
  await tick(50);
  assert.deepEqual(await (await post('/api/slots/routine/release', { session_id: sid })).json(), { released: true });
  const got = await asking;
  assert.equal(got.admitted, true);
  assert.deepEqual(await (await post('/api/slots/routine/beat', { session_id: sid2 })).json(), { admitted: true });
  assert.deepEqual(await (await post('/api/slots/routine/release', { session_id: sid2 })).json(), { released: true });
  assert.equal(tasks.slots.status().used, 0);
});

test('a task asking while a routine run holds the only slot waits in line for it', async (t) => {
  const { tasks, post } = await serve(t, { limit: 1 });
  const sid = 'cron_c0ffee12ab34_20261029_150001';
  assert.equal((await (await post('/api/slots/routine', { session_id: sid })).json()).admitted, true);
  const t1 = { id: 4242, ref: 'SYS-42', priority: 'normal' };
  let went = false;
  const p = tasks.slots.acquire(t1).then((rel) => ((went = true), rel));
  await tick(30);
  assert.equal(went, false);
  assert.equal(tasks.slots.queue()[0].taskId, t1.id);
  await post('/api/slots/routine/release', { session_id: sid });
  (await p)();
  assert.equal(went, true);
});

test('Working tab: routine runs waiting sit in the In line list at their place among the tasks', async () => {
  const { inboxHtml } = await import('../src/views.js');
  const t = (ref, title) => ({ ref, title, status: 'working', updated_at: Date.now(), summary: '', tags: [] });
  const a = t('SYS-1', 'First task');
  const b = t('SYS-2', 'Third task');
  const places = new Map([['SYS-1', { position: 1 }], ['SYS-2', { position: 3 }]]);
  const html = inboxHtml({
    groups: { needs_you: [], review: [], working: [a, b], waiting: [], done: [] },
    counts: {},
    tab: 'working',
    optionsOf: () => [],
    nowOf: () => null,
    placeOf: (x) => places.get(x.ref) || null,
    lineRoutines: [{ position: 2, routine: { title: 'Inbox routine', href: '/type/7' }, held: false }],
  });
  const iFirst = html.indexOf('First task');
  const iRoutine = html.indexOf('Inbox routine');
  const iThird = html.indexOf('Third task');
  assert.ok(iFirst > 0 && iFirst < iRoutine && iRoutine < iThird, 'in run order: task 1, routine 2, task 3');
  assert.match(html, /In line · in the order they will start/);
  assert.match(html, /href="\/type\/7"/);
  assert.match(html.replace(/<[^>]+>/g, ''), /2nd in line · Routine run/);
});

test('Working tab: a routine run alone in line still gets the In line list', async () => {
  const { inboxHtml } = await import('../src/views.js');
  const html = inboxHtml({
    groups: { needs_you: [], review: [], working: [], waiting: [], done: [] },
    counts: {},
    tab: 'working',
    optionsOf: () => [],
    nowOf: () => null,
    lineRoutines: [{ position: 1, routine: { title: 'Daily social post', href: '/type/9' }, held: false }],
  });
  assert.match(html, /In line · starts when a slot frees/);
  assert.match(html, /Daily social post/);
  assert.match(html, /Next to run · Routine run/);
});

test('moving a task up the line past a waiting routine run puts it ahead; the routine keeps its place otherwise', async () => {
  const { slots } = line({ limit: 2, routines: 1, held: [99] });
  assert.equal(await slots.routineAsk(meta(9)).wait, true);
  const r = slots.routineAsk(meta(1));
  await tick(2);
  const p = slots.acquire(task(5));
  await tick(2);
  assert.deepEqual(slots.queue().map((w) => w.taskId), [r.key, 5]);
  assert.ok(slots.moveInLine(5, 'up'));
  assert.deepEqual(slots.queue().map((w) => w.taskId), [5, r.key]);
  assert.equal(slots.queue()[1].routine.title, 'Routine 1');
  slots.stop();
  await assert.rejects(p);
});

test("Hermes' local-<hash> run ids are taken with the job id and named after the app's routine", async (t) => {
  const { tasks, post } = await serve(t, { limit: 1 });
  await post('/api/slots/routine', { session_id: 'cron_c0ffee12ab34_20261029_160001' });
  const sid = 'local-5adcd2babf4df3769dab86ef5ca5ace1e216b2c2de76756d1d929cae14a0c69b';
  const r = await (await post('/api/slots/routine', { session_id: sid, job_id: 'c0ffee12ab34', name: 'x', wait_s: 0.1 })).json();
  assert.deepEqual([r.admitted, r.position], [false, 1]);
  assert.equal(tasks.slots.queue()[0].routine.title, 'Inbox routine');
  assert.deepEqual(await (await post('/api/slots/routine/release', { session_id: sid, job_id: 'c0ffee12ab34' })).json(), { released: true });
});

test("a routine's priority places its runs in the line, and changing it moves a run already waiting", async () => {
  const { slots } = line({ limit: 2, routines: 1, held: [99] });
  assert.equal(await slots.routineAsk(meta(9)).wait, true);
  const p1 = slots.acquire(task(1));
  await tick(2);
  const r = slots.routineAsk(meta(3, { typeId: 3, priority: 'high' }));
  await tick(2);
  assert.deepEqual(slots.queue().map((w) => w.taskId), [r.key, 1], 'a High routine goes before a Normal task that waited longer');
  assert.equal(slots.routineReprioritise(3, 'low'), 1);
  assert.deepEqual(slots.queue().map((w) => w.taskId), [1, r.key], 'turned Low, it drops behind');
  assert.equal(slots.queue()[1].priority, 'low');
  slots.stop();
  await assert.rejects(p1);
});

test('POST /type/:id/priority sets the routine priority; the next ask waits at it; the routine page shows the control', async (t) => {
  const { db, tasks, base, post } = await serve(t, { limit: 1 });
  const id = db.prepare("SELECT id FROM task_types WHERE cron_job_id = 'c0ffee12ab34'").get().id;
  const { routinePrio } = await import('../src/views.js');
  assert.match(routinePrio({ id, priority: 'normal' }), new RegExp(`action="/type/${id}/priority"`));
  assert.match(routinePrio({ id, priority: 'high' }), /class="seg p-high on"/);
  // signed in as no one: the page route needs a login, so set it the way the MCP tool does
  const r = await fetch(`${base}/type/${id}/priority`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ priority: 'high' }) });
  assert.ok([302, 303, 401].includes(r.status), 'the owner route needs a login');
  db.prepare('UPDATE task_types SET priority = ? WHERE id = ?').run('high', id);
  await post('/api/slots/routine', { session_id: 'cron_c0ffee12ab34_20261029_170001' });
  const p = tasks.slots.acquire({ id: 7, ref: 'SYS-7', priority: 'normal' }, { owner: true });
  await tick(5);
  const a = await (await post('/api/slots/routine', { session_id: 'cron_c0ffee12ab34_20261029_170002', wait_s: 0.1 })).json();
  assert.equal(a.position, 1, 'a High routine run goes ahead of a Normal task, even the owner\'s own words');
  assert.equal(tasks.slots.queue()[0].priority, 'high');
  tasks.slots.stop();
  await assert.rejects(p);
});


// Routine limit: routines hold at most N slots; the tasks behind a capped routine go first.

test('the routine limit defaults to 3 and never exceeds the run limit', () => {
  const db = openDb(':memory:');
  writeLimit(db, 8);
  assert.equal(DEFAULT_ROUTINE_LIMIT, 3);
  assert.equal(readRoutineLimit(db), 3);
  writeRoutineLimit(db, 6);
  writeLimit(db, 4);
  assert.equal(readRoutineLimit(db), 4, 'capped by the run limit');
  assert.throws(() => writeRoutineLimit(db, 0));
});

test('past the routine limit a routine run waits even with slots free, and tasks behind it go first', async () => {
  const { slots } = line({ limit: 8, routines: 2 });
  const a = slots.routineAsk(meta(1));
  const b = slots.routineAsk(meta(2));
  assert.equal(await a.wait, true);
  assert.equal(await b.wait, true);
  const c = slots.routineAsk(meta(3));
  let third = false;
  c.wait.then((ok) => (third = ok));
  await tick(5);
  assert.equal(third, false, 'two routines hold their share; the third waits');
  const st = slots.status();
  assert.equal(st.used, 2);
  assert.equal(st.routinesUsed, 2);
  assert.equal(st.routineLimit, 2);
  assert.equal(st.waiting[0].routineCap, 2, 'shown as held for the routine limit');
  // A carry-on task (app's own work, behind the waiting routine in order) still goes at once.
  let went = false;
  const p = slots.acquire(task(5)).then((rel) => ((went = true), rel));
  await tick(5);
  assert.equal(went, true, 'the capped routine is not ahead of anyone');
  (await p)();
  // Background starts are not refused for 'others are waiting' because of a capped routine.
  (await slots.acquire(task(6), { background: true }))();
  slots.routineEnd(SID(1));
  await until(() => third === true);
  assert.equal(slots.status().routinesUsed, 2, 'the third takes the freed routine slot');
});

test('Run now lets a capped routine run through', async () => {
  const { slots } = line({ limit: 8, routines: 1 });
  assert.equal(await slots.routineAsk(meta(1)).wait, true);
  const c = slots.routineAsk(meta(2));
  let ok = false;
  c.wait.then((v) => (ok = v));
  await tick(5);
  assert.equal(ok, false);
  assert.equal(slots.runNow(routineKey(SID(2))), true);
  await until(() => ok === true);
});

test('raising the routine limit lets a waiting routine run through on the next pump', async () => {
  const { db, slots } = line({ limit: 8, routines: 1 });
  assert.equal(await slots.routineAsk(meta(1)).wait, true);
  const c = slots.routineAsk(meta(2));
  let ok = false;
  c.wait.then((v) => (ok = v));
  await tick(5);
  assert.equal(ok, false);
  writeRoutineLimit(db, 2);
  slots.pump();
  await until(() => ok === true);
});


// Kept routine slots: routines always get their share, tasks share the rest.

test('a routine run under the routine number goes even while tasks hold more than the limit', async () => {
  const { slots } = line({ limit: 3, routines: 1, held: [1, 2, 3, 4] });
  const r = slots.routineAsk(meta(1));
  assert.equal(await r.wait, true);
  assert.equal(slots.status().used, 5);
  assert.equal(slots.status().routinesUsed, 1);
});

test('tasks use a routine slot nobody needs, but not one a routine is waiting for', async () => {
  const { slots, holding } = line({ limit: 3, routines: 1, held: [1] });
  (await slots.acquire(task(2)))();
  holding.add(2);
  (await slots.acquire(task(3)))();
  holding.add(3);
  assert.equal(slots.status().used, 3, 'tasks borrowed the idle routine slot');
  assert.equal(await slots.routineAsk(meta(1)).wait, true, 'the routine still gets its kept slot');
  holding.delete(3);
  let went = false;
  const p = slots.acquire(task(4)).then((rel) => ((went = true), rel));
  await tick(5);
  assert.equal(went, false, 'two tasks plus the routine slot fill the limit of 3');
  holding.delete(2);
  slots.pump();
  await until(() => went);
  holding.add(4);
  (await p)();
  await assert.rejects(slots.acquire(task(5), { background: true }), /kept for routines/);
});

test('a free slot goes to nobody over their share: tasks at theirs wait while a routine waits for its', async () => {
  const { slots, holding } = line({ limit: 3, routines: 2, held: [1] });
  assert.equal(await slots.routineAsk(meta(1)).wait, true);
  assert.equal(await slots.routineAsk(meta(2)).wait, true);
  const r3 = slots.routineAsk(meta(3));
  let r3ok = false;
  r3.wait.then((v) => (r3ok = v));
  holding.delete(1);
  slots.pump();
  let went = false;
  const p = slots.acquire(task(9)).then((rel) => ((went = true), rel));
  await tick(5);
  assert.equal(went, true, 'one task fits beside the two kept routine slots');
  (await p)();
  assert.equal(r3ok, false, 'the third routine is over the routine number');
  slots.routineEnd(SID(1));
  await until(() => r3ok === true);
});

// A routine run waiting here for a slot holds its request open for up to 25 s, so one is
// open almost all the time. Waiting, it does nothing: a freeze then was background work (or
// another request), and naming the wait hid the real cause.
test('a freeze while a routine run waits for a slot is not blamed on the wait', async (t) => {
  const recorded = [];
  // The watch's clock and the process's CPU use are fed in: the freeze it finds is exactly the one made
  // here, background work holding the thread 1.3 s, whatever else the host is doing. (A real busy loop
  // measured the host as well: preempted on a busy machine it read as a wait, not work, and a slow
  // moment of the host's own could add a second freeze.) The request, its wait and the watch's timer
  // are the real ones.
  let clock = 1_000_000;
  let cpu = 0;
  const stalls = createStallWatch({ record: (e) => recorded.push(e), now: () => clock, resources: () => ({ cpu, majflt: 0, invol: 0, vol: 0 }), pressure: () => ({}) });
  t.after(() => stalls.stop());
  const LATER = 'cron_c0ffee12ab34_20261029_163001';
  let parked;
  const isParked = new Promise((r) => (parked = r));
  const idleWhile = stalls.idleWhile;
  stalls.idleWhile = (req, wait) => {
    const out = idleWhile(req, wait);
    if (req.body?.session_id === LATER) parked();
    return out;
  };
  const { post } = await serve(t, { limit: 1, stalls });
  assert.equal((await (await post('/api/slots/routine', { session_id: 'cron_c0ffee12ab34_20261029_160001' })).json()).admitted, true);
  stalls.start();
  const waiting = post('/api/slots/routine', { session_id: LATER, wait_s: 3 }).then((r) => r.json());
  // The later run is waiting for a slot (a wait the app no longer marks ends the test here, not hangs it).
  await Promise.race([isParked, waiting.then(() => assert.fail('the waiting run was never marked as waiting'))]);
  // The thread held 1.3 s past the watch's next tick (every 250 ms), working the whole time.
  clock += 250 + 1300;
  cpu += 1300;
  await until(() => recorded.length > 0);
  await tick(600); // a few more of the watch's ticks: nothing else is recorded
  assert.equal(recorded.length, 1, JSON.stringify(recorded));
  assert.equal(recorded[0].where, 'background');
  assert.deepEqual(recorded[0].detail.pages, [], 'the waiting routine run is never named');
  assert.match(recorded[0].message, /^Server froze for 1\.3 s \(background work, no page request open\)$/);
  assert.equal((await waiting).admitted, false);
});

test('a freeze in a routine slot request that is not waiting still names it', async () => {
  const recorded = [];
  let now = 0;
  const stalls = createStallWatch({ record: (e) => recorded.push(e), now: () => now });
  const req = { method: 'POST', originalUrl: '/api/slots/routine' };
  const res = { on: (ev, fn) => (res[ev] = fn) };
  stalls.middleware(req, res, () => {});
  now = 100;
  let done;
  const waited = stalls.idleWhile(req, new Promise((r) => (done = r)));
  now = 2000;
  stalls.freeze(1500, now); // during the wait: not this request
  done();
  await waited;
  now = 4000;
  stalls.freeze(1500, now); // after the wait, the request is working again (e.g. answering): named
  res.finish();
  assert.deepEqual(recorded.map((e) => e.detail.pages), [[], ['POST /api/slots/routine']]);
});
