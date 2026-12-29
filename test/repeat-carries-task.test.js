import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { getTask } from '../src/db.js';
import { mainAgent } from '../src/people.js';
import { createRepeats } from '../src/repeats.js';
import { dueReason, findDue, parkedOn } from '../src/stale.js';
import { createWorkers } from '../src/workers.js';
import { quiet, setup, tick, until } from './helpers.js';

// A task was filed for later (start=false) with a one-off job on TechTeamUp's own timetable, seven weeks
// ahead. The status review only knew the agent's scheduled jobs, so it read the task as filed and never
// started, and began the work fifteen minutes later. The timetable carries a task like any scheduled job.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const PW = 'correct horse battery staple';
const dateOf = (ms) => new Date(ms).toISOString().slice(0, 10);

async function filed(t, rule, { on = true, summary = '' } = {}) {
  const f = setup();
  t.after(() => f.tasks.stop());
  const repeats = createRepeats({ db: f.db, tasks: f.tasks, on, log: quiet });
  await f.tasks.create({ brand: 'SC', title: 'Read what the roadmap moved', brief: 'Compare every changed page', start: false });
  const task = getTask(f.db, 'SC-1');
  if (summary) f.tasks.update('SC-1', { summary, notify: false });
  const job = rule && repeats.add(task, null, { what: 'Do the comparison in the brief', ...rule });
  const set = (o) => f.db.prepare(`UPDATE repeats SET ${Object.keys(o).map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...o, id: job.id });
  const at = (ms) => dueReason(f.db, getTask(f.db, 'SC-1'), { now: Date.now() + ms })?.code ?? null;
  const parked = (ms = 0) => parkedOn(f.db, task.id, Date.now() + ms);
  return { ...f, repeats, id: task.id, job, set, at, parked };
}
const inDays = (n) => ({ every: 'once', date: dateOf(Date.now() + n * DAY), time: '09:30' });

test('filed for a date seven weeks ahead: nothing starts or reviews it before then, summary or not', async (t) => {
  for (const summary of ['', 'Booked for the 15th']) {
    const c = await filed(t, inDays(51), { summary });
    const next = c.job && c.repeats.upcoming()[0].next - Date.now();
    for (const ms of [16 * MIN, 5 * HOUR, 2 * DAY, 30 * DAY, next - MIN]) assert.equal(c.at(ms), null, `${summary || 'no summary'}, ${Math.round(ms / HOUR)} hours on`);
    assert.deepEqual(findDue(c.db, { now: Date.now() + 5 * HOUR }), []);
  }
});

test('it is parked until that run, once, in the words of its job', async (t) => {
  const c = await filed(t, inDays(51));
  const p = c.parked(16 * MIN);
  assert.equal(p.next, c.repeats.upcoming()[0].next);
  assert.equal(p.repeat, c.job.id);
  assert.match(p.line, /^Once, .*: Do the comparison in the brief$/);
});

test('a dated job that did not start on time carries nothing: the task is caught', async (t) => {
  const c = await filed(t, inDays(51));
  c.set({ next_at: Date.now() + 16 * MIN - 5000 });
  assert.equal(c.at(16 * MIN), null, 'due this moment: the timetable is about to start it');
  c.set({ next_at: Date.now() - 10 * MIN });
  assert.equal(c.at(16 * MIN), 'never_started', 'its time went by and nobody took it');
  assert.equal(c.parked(), null);
  c.set({ next_at: null, due_at: Date.now() - 10 * MIN, held: 'having no AI account to work with' });
  assert.equal(c.at(16 * MIN), 'never_started', 'due and held up');
  assert.equal(c.parked(), null);
});

test('stopped, done, refused or with the timetable off: it carries nothing', async (t) => {
  const c = await filed(t, inDays(51));
  const next = c.repeats.upcoming()[0].next;
  for (const o of [{ status: 'stopped' }, { status: 'done' }, { skipped: "Couldn't start today at 09:30: no access" }]) {
    c.set({ status: 'on', skipped: '', next_at: next, ...o });
    assert.equal(c.at(16 * MIN), 'never_started', JSON.stringify(o));
    assert.equal(c.parked(), null, JSON.stringify(o));
  }
  c.set({ status: 'on', skipped: 'Missed yesterday: the task was paused' });
  assert.equal(c.at(16 * MIN), null, 'a time missed over a pause is not a failure');
  const off = await filed(t, inDays(51), { on: false });
  assert.equal(off.at(16 * MIN), 'never_started');
  assert.equal(off.parked(), null);
});

test('once it has run the usual clock starts from that run', async (t) => {
  const c = await filed(t, inDays(3));
  const ran = Date.now() + 3 * DAY;
  c.db.prepare("INSERT INTO task_runs (run_id, task_id, kind, status, created_at, ended_at) VALUES ('r1', ?, 'repeat', 'completed', ?, ?)").run(c.id, ran, ran);
  c.set({ status: 'done', next_at: null, last_at: ran });
  c.tasks.update('SC-1', { summary: 'Comparison running', notify: false });
  assert.equal(c.at(3 * DAY + HOUR), null, 'not the moment its turn ends');
  assert.equal(c.at(3 * DAY + 4 * HOUR + MIN), 'working_review');
});

test('a job that comes round: parked at its next run, checked a day after it ran, weekly if it never does', async (t) => {
  // Half a day off, whatever the clock says: a set time failed whenever the tests ran in the 16 minutes before it.
  const time = new Date(Date.now() + 12 * HOUR).toISOString().slice(11, 16);
  for (const rule of [{ every: 'day', time }, { every: 'week', days: ['mon'], time }, { every: 'hour', hours: 3 }]) {
    const c = await filed(t, rule);
    const later = (ms) => c.set({ next_at: Date.now() + ms + HOUR }); // it moved on, as the timetable does
    assert.equal(c.parked().next, c.repeats.upcoming()[0].next);
    assert.equal(c.at(16 * MIN), null, 'never started, and carried');
    later(3 * DAY);
    assert.equal(c.at(3 * DAY), null, 'nothing has run, so there is nothing new to find');
    c.set({ last_at: Date.now() + MIN });
    assert.equal(c.at(3 * DAY), 'working_review', 'it has run since');
    c.set({ last_at: null });
    later(7 * DAY);
    assert.equal(c.at(7 * DAY + MIN), 'working_review', 'the weekly safety check');
  }
});

test('other work still going: not parked, and the four-hour check stands', async (t) => {
  const c = await filed(t, inDays(51));
  createWorkers({ db: c.db, adapter: {}, log: quiet }).attach('SC-1', { kind: 'process', id: '4242', title: 'Build' });
  assert.equal(c.db.prepare('SELECT status FROM workers WHERE task_id = ?').get(c.id).status, 'running');
  assert.equal(c.parked(), null);
  assert.equal(c.at(4 * HOUR + MIN), 'working_review');
});

test('with a scheduled job as well, the sooner of the two is when it picks up', async (t) => {
  const c = await filed(t, inDays(20));
  c.db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, next_run_at, schedule) VALUES ('Check', 'job1', 1, ?, 'once at x')").run(new Date(Date.now() + 5 * DAY).toISOString());
  createWorkers({ db: c.db, adapter: {}, log: quiet }).attach('SC-1', { kind: 'cron_job', id: 'job1', title: 'Check the link' });
  c.db.prepare("UPDATE workers SET status = 'scheduled'").run();
  assert.equal(c.parked().title, 'Check the link');
  assert.equal(c.parked().repeat, undefined);
  assert.equal(c.at(4 * DAY), null);
  c.db.prepare('UPDATE task_types SET next_run_at = ?').run(new Date(Date.now() + 40 * DAY).toISOString());
  assert.equal(c.parked().repeat, c.job.id);
});

// The end of a turn: "Set the correct status now" (a second turn), or after a review the card asking to close it.
test('a turn that leaves the task to its dated job is not told nothing is running', async (t) => {
  for (const kind of ['message', 'review']) {
    for (const carried of [true, false]) {
      const c = await filed(t, carried ? inDays(51) : null, { summary: 'Booked for the 15th' });
      const old = Date.now() - 100 * DAY;
      c.db.prepare("INSERT INTO task_runs (run_id, task_id, kind, status, created_at, ended_at) VALUES ('r0', ?, 'start', 'completed', ?, ?)").run(c.id, old, old);
      c.db.prepare("UPDATE tasks SET created_at = ?, session_id = COALESCE(session_id, 'api_1') WHERE id = ?").run(old, c.id);
      if (kind === 'review') {
        c.db.prepare('UPDATE tasks SET review_requested_at = ? WHERE id = ?').run(Date.now(), c.id);
        await c.tasks.review('SC-1');
      } else await c.tasks.message('SC-1', 'How is it going?');
      await until(() => c.adapter.runs.length === 1);
      if (kind === 'review') assert.equal(/Repeating job \d+ \(Once, /.test(c.adapter.runs[0].input), carried, 'the review is told what carries the task');
      c.adapter.status[c.adapter.runs[0].id] = { status: 'completed' };
      await until(() => !c.tasks.activeRun(c.id) || c.adapter.runs.length > 1);
      await tick(60);
      const now = getTask(c.db, 'SC-1');
      if (carried) {
        assert.equal(c.adapter.runs.length, 1, `${kind}: no second turn`);
        assert.equal(now.status, 'working');
      } else if (kind === 'message') assert.equal(c.adapter.runs.length, 2, 'nothing carries it: one status nudge');
      else assert.equal(now.status, 'needs_you', 'nothing carries it: the card');
    }
  }
});

test('on the page: under Upcoming once, out of Working and its count; a member, who has no Upcoming, keeps it in Working', async (t) => {
  const c = await filed(t, null);
  const { db, tasks, adapter } = c;
  await setOwner(db, 'owner@example.test', PW);
  const mem = Number(await addPerson(db, { email: 'mem@example.test', name: 'Mem', role: 'member', password: PW }));
  db.prepare("INSERT INTO access (user_id, kind, value) VALUES (?, 'workspace', ?)").run(mem, String(getTask(db, 'SC-1').brand_id));
  db.prepare('INSERT INTO user_agents (user_id, agent_id) VALUES (?, ?)').run(mem, mainAgent(db).id);
  await tasks.create({ brand: 'SC', title: 'Walrus census', brief: 'b', start: false, owner: '1' });
  await tasks.create({ brand: 'SC', title: 'Ferret figures', brief: 'b', start: false, owner: String(mem) });
  c.repeats.add(getTask(db, 'SC-2'), 1, { what: 'Count the walruses', ...inDays(51) });
  c.repeats.add(getTask(db, 'SC-3'), mem, { what: 'Count the ferrets', every: 'day', time: '08:00' });
  const app = createApp({ db, tasks, repeats: c.repeats, adapter, auth: createAuth({ db, log: quiet, delayMs: 1, bearer: 'account' }), mcpToken: 'account', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = async (email) => {
    const cookie = (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email, password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
    const html = await (await fetch(`${base}/?tab=working`, { headers: { Cookie: cookie, Accept: 'text/html' } })).text();
    const panel = (s) => html.split('data-panel="').find((x) => x.startsWith(`${s}"`))?.split('</section>')[0] || '';
    const n = (s) => Number(html.match(new RegExp(`id="tab-${s}"[^>]*>.*?<span class="tab-n">(\\d+)</span>`))?.[1]);
    return { panel, n };
  };
  const own = await page('owner@example.test');
  assert.doesNotMatch(own.panel('working'), /Walrus census/);
  assert.equal(own.panel('upcoming').match(/Walrus census/g)?.length, 1, 'one row, not one for the task and one for its job');
  assert.match(own.panel('upcoming'), /Once, [^<]*: Count the walruses/);
  assert.equal(own.n('working'), 1, 'only the task nothing carries');
  const m = await page('mem@example.test');
  for (const x of [/Read what the roadmap moved/, /Walrus census/, /Ferret figures/]) assert.match(m.panel('working'), x);
  assert.equal(m.n('working'), 3, 'every task of their workspace is in a list they have');
});
