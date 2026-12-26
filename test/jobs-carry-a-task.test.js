import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { getTask } from '../src/db.js';
import { createRepeats } from '../src/repeats.js';
import { createApp } from '../src/server.js';
import { CARRIED_FALLBACK_MS, findDue, IDLE_MS, parkedOn, STALE_MS } from '../src/stale.js';
import { appNudge } from '../src/timeline.js';
import { quiet, setup, tick, until } from './helpers.js';

// A task whose only work left was two one-off jobs on the timetable (task_repeat), days ahead, was told
// "nothing running" as its turn ended, and a later status review would have put "Carry on, or close it?" to
// its owner. Only scheduled jobs attached from the agent's own scheduler counted. A job on the timetable
// carries a Working task just the same: no reminder, no card, and the task waits under Upcoming.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const CARD = 'Nothing is running on this. Carry on, or close it?';
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const once = (days) => ({ what: 'Send the second batch', every: 'once', date: dayOf(Date.now() + days * DAY), time: '09:45' });
const weekly = { what: 'Read the new replies', every: 'week', days: ['mon'], time: '08:00' };

// A Working task whose first turn is going, and the timetable.
async function start(t, { on = true } = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const repeats = createRepeats({ db: ctx.db, tasks: ctx.tasks, on, log: quiet });
  await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Second batch', brief: 'b' });
  await until(() => ctx.adapter.runs.length === 1);
  const task = () => getTask(ctx.db, 'SYS-1');
  const set = (o) => ctx.db.prepare(`UPDATE repeats SET ${Object.keys(o).map((k) => `${k} = @${k}`).join(', ')}`).run(o);
  // The newest turn ends, leaving the task Working.
  const end = async () => {
    const id = `run_${ctx.adapter.runs.length}`;
    ctx.adapter.status[id] = { status: 'completed' };
    await until(() => ctx.db.prepare('SELECT status FROM task_runs WHERE run_id = ?').get(id).status === 'completed');
    await tick(80);
  };
  // The app's own status review, asked for now.
  const review = async () => {
    ctx.db.prepare('UPDATE tasks SET review_requested_at = ?').run(Date.now());
    const n = ctx.adapter.runs.length;
    await ctx.tasks.review('SYS-1');
    await until(() => ctx.adapter.runs.length === n + 1);
    await end();
  };
  return { ...ctx, repeats, task, set, end, review };
}

const CARRY = [
  ['a one-off days ahead', once(4), {}],
  ['a weekly job', weekly, {}],
  ['a job due this moment, not looked at yet', once(4), { next_at: Date.now() - 5000 }],
  ['a job that came due while the turn was going', weekly, { due_at: Date.now() - 40 * MIN, held: 'another turn of the task' }],
];
const NOT = [
  ['a stopped job', once(4), { status: 'stopped', next_at: null }],
  ['a one-off that has run', once(4), { status: 'done', next_at: null }],
  ['an overdue job the timetable never started', once(4), { next_at: Date.now() - HOUR }],
];
for (const [name, job, state] of CARRY) {
  test(`${name}: no "nothing running" turn, and the review puts no card up`, async (t) => {
    const c = await start(t);
    c.repeats.add(c.task(), null, job);
    if (Object.keys(state).length) c.set(state);
    await c.end();
    assert.equal(c.adapter.runs.length, 1, 'no reminder');
    await c.review();
    assert.equal(c.task().status, 'working');
    assert.equal(c.task().needs, '');
    assert.equal(c.adapter.runs.length, 2);
  });
}
for (const [name, job, state] of NOT) {
  test(`${name} carries nothing: the reminder goes, and the review puts the card up`, async (t) => {
    const c = await start(t);
    c.repeats.add(c.task(), null, job);
    c.set(state);
    await c.end();
    await until(() => c.adapter.runs.length === 2);
    assert.match(c.adapter.runs[1].input, /still marked Working and nothing running/);
    await c.end();
    await c.review();
    assert.equal(c.task().status, 'needs_you');
    assert.equal(c.task().needs, CARD);
  });
}

test('a job due but held up carries nothing', async (t) => {
  const c = await start(t);
  c.repeats.add(c.task(), null, weekly);
  c.set({ due_at: Date.now() - HOUR, held: 'having no AI account to work with' });
  c.db.prepare('UPDATE tasks SET ai_wait = ?').run('{}');
  assert.equal(parkedOn(c.db, c.task().id), null);
  await c.end();
  await until(() => c.adapter.runs.length === 2);
  assert.match(c.adapter.runs[1].input, /nothing running/);
});

test('a run of a repeating job that says nothing is asked once what it found; one that does is left alone', async (t) => {
  for (const told of [false, true]) {
    const c = await start(t);
    c.repeats.add(c.task(), null, weekly);
    await c.end();
    c.set({ next_at: Date.now() - 1000 });
    await c.repeats.tick();
    await until(() => c.adapter.runs.length === 2);
    assert.match(c.adapter.runs[1].input, /Repeating job/);
    if (told) c.tasks.update('SYS-1', { summary: 'Three new replies', notify: false });
    await c.end();
    assert.equal(c.adapter.runs.length, told ? 2 : 3);
    if (told) continue;
    assert.match(c.adapter.runs[2].input, /ended without a word/);
    assert.match(appNudge(c.adapter.runs[2].input), /^Asked .+ what the repeating job found$/);
    await c.end();
    assert.equal(c.adapter.runs.length, 3, 'once');
  }
});

test('with the timetable switched off, a job left in the table carries nothing', async (t) => {
  const c = await start(t, { on: false });
  c.repeats.add(c.task(), null, once(4));
  await c.end();
  await until(() => c.adapter.runs.length === 2);
  assert.match(c.adapter.runs[1].input, /nothing running/);
  assert.equal(parkedOn(c.db, c.task().id), null);
});

test('the status review leaves it alone until its job: a day after a one-off, weekly for a repeating one', async (t) => {
  const c = await start(t);
  const { id } = c.repeats.add(c.task(), null, once(4));
  await c.end();
  c.tasks.update('SYS-1', { summary: 'Batch two goes on its date', notify: false });
  const due = (ms) => findDue(c.db, { now: Date.now() + ms }).length > 0;
  assert.equal(due(STALE_MS + HOUR), false);
  assert.equal(due(2 * DAY), false, 'nothing can move before the job');
  c.repeats.edit(c.task(), null, id, weekly);
  c.set({ next_at: Date.now() + 30 * DAY });
  assert.equal(due(IDLE_MS + HOUR), false, 'it has not run since the last check');
  assert.equal(due(CARRIED_FALLBACK_MS + HOUR), true);
  c.set({ last_at: Date.now() + MIN });
  assert.equal(due(IDLE_MS + HOUR), true, 'a day after it has run');
  c.repeats.stop(c.task(), id, 'stopped');
  assert.equal(due(STALE_MS + HOUR), true, 'stopped: the usual four hours');
});

test('a scheduled job attached as well: the task picks up at whichever comes first', async (t) => {
  const c = await start(t);
  const job = c.repeats.add(c.task(), null, once(4));
  await c.end();
  const { id } = c.task();
  c.db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, schedule, next_run_at) VALUES ('Check', 'job1', 1, 'once at 2027-01-01 09:00', ?)").run(new Date(Date.now() + DAY).toISOString());
  c.db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, created_at) VALUES (?, 1, 'cron_job', 'job1', 'Check', 'scheduled', ?, ?)").run(id, Date.now(), Date.now());
  assert.equal(parkedOn(c.db, id).title, 'Check');
  c.db.prepare('UPDATE task_types SET next_run_at = ?').run(new Date(Date.now() + 9 * DAY).toISOString());
  assert.deepEqual(parkedOn(c.db, id), { next: job.next, line: `${job.when}: Send the second batch`, repeat: job.id, dated: ['job1'] });
});

test('on the lists: out of Working and its count, once in Upcoming for each job, and staff keep it in Working', async (t) => {
  const c = await start(t);
  const PW = 'correct horse battery staple';
  await setOwner(c.db, 'owner@example.test', PW);
  const staff = Number(await addPerson(c.db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW }));
  const first = c.repeats.add(c.task(), null, once(4));
  c.repeats.add(c.task(), null, { ...once(9), what: 'Read the results' });
  const auth = createAuth({ db: c.db, log: quiet, delayMs: 1, bearer: 'x' });
  const server = await new Promise((r) => { const s = createApp({ db: c.db, tasks: c.tasks, repeats: c.repeats, adapter: c.adapter, auth, mcpToken: 'x', urgentToken: 'u', log: quiet }).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const see = async (who, tab) => {
    const cookie = (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email: `${who}@example.test`, password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
    const html = await (await fetch(`${base}/?tab=${tab}`, { headers: { Cookie: cookie, Accept: 'text/html' } })).text();
    const at = html.indexOf(`data-panel="${tab}"`);
    const next = html.indexOf('data-panel="', at + 20);
    return { panel: html.slice(at, next < 0 ? undefined : next), count: Number(html.split(`id="tab-${tab}"`)[1]?.split('class="tab-n">')[1]?.split('<')[0] || 0) };
  };
  const rows = (panel) => panel.split('data-task="SYS-1"').length - 1;
  assert.equal(rows((await see('owner', 'working')).panel), 1, 'its turn is going: Working');
  await c.end();
  const work = await see('owner', 'working');
  assert.equal(rows(work.panel), 0);
  assert.equal(work.count, 0);
  assert.match(work.panel, /1 task picks up by itself on a date: see Upcoming/);
  const up = await see('owner', 'upcoming');
  assert.equal(rows(up.panel), 2, 'one row for each job, none twice');
  assert.match(up.panel, /Send the second batch/);
  assert.match(up.panel, /Read the results/);
  c.repeats.stop(c.task(), first.id, 'stopped');
  assert.equal(rows((await see('owner', 'upcoming')).panel), 1);
  // Staff have no Upcoming tab: their own task stays where they can find it.
  c.db.prepare('UPDATE tasks SET owner_id = ?').run(staff);
  const theirs = await see('sam', 'working');
  assert.equal(rows(theirs.panel), 1);
  assert.equal(theirs.count, 1);
});
