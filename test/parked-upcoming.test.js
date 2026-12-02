import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, listTasks } from '../src/db.js';
import { parkedOn } from '../src/stale.js';
import { inboxHtml } from '../src/views.js';

// The owner found week-old tasks in the Working list (a link going live 15 Dec, a switch on
// 24 Dec) that nobody was working on: each only waited for one of our own scheduled jobs attached
// to it. Such a task is parked: it leaves the Working tab and its count, and shows in Upcoming at
// the time it picks up, in place of its own dated one-off job.

const NOW = Date.parse('2026-12-01T09:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const DAY = 86400_000;

function seed() {
  const db = openDb(':memory:');
  db.prepare("INSERT OR IGNORE INTO brands (id, key, name) VALUES (1, 'SYS', 'Systems')").run();
  const add = (id, title) => db.prepare("INSERT INTO tasks (id, ref, brand_id, title, status, priority, created_at, updated_at) VALUES (?, ?, 1, ?, 'working', 'normal', 0, ?)").run(id, `SYS-${id}`, title, NOW - 7 * DAY);
  const job = (typeId, jobId, name, schedule, next) => db.prepare('INSERT INTO task_types (id, name, cron_job_id, enabled, schedule, next_run_at) VALUES (?, ?, ?, 1, ?, ?)').run(typeId, name, jobId, schedule, iso(next));
  let n = 0;
  const worker = (taskId, kind, source, status, title) => db.prepare('INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(taskId, ++n, kind, source, title, status, NOW - DAY, NOW - DAY);

  add(1, 'Link swap: our link goes live 15 Dec');
  job(11, 'jobA', 'SC-179 publish return link', 'once at 2026-12-15 10:20', NOW + 14 * DAY);
  worker(1, 'cron_job', 'jobA', 'scheduled', '15 Dec: publish the return link');

  add(2, 'Weekly update run');
  worker(2, 'process', '12345', 'running', 'Update batch');

  add(3, 'Plain working task'); // no worker: really being started/worked, stays Working

  add(4, 'Approvals container');
  job(12, 'jobR', 'Weekly outreach drafts', '36 9 * * 2', NOW + 2 * DAY);
  worker(4, 'cron_job', 'jobR', 'scheduled', 'Weekly outreach drafts');

  add(5, 'Check running now');
  job(13, 'jobC', 'Acceptance check', 'once at 2026-12-01 09:00', NOW + DAY);
  worker(5, 'cron_job', 'jobC', 'scheduled', 'Acceptance check');
  db.prepare('INSERT INTO cron_runs (cron_job_id, session_id, started_at, last_active) VALUES (?, ?, ?, ?)').run('jobC', 'cron_jobC_1', (NOW - 60_000) / 1000, (NOW - 30_000) / 1000);
  return db;
}

test('a Working task whose only activity is our own scheduled job is parked until that run', () => {
  const db = seed();
  const p = parkedOn(db, 1, NOW);
  assert.ok(p, 'the dated one-off carries it');
  assert.equal(p.next, NOW + 14 * DAY);
  assert.deepEqual(p.dated, ['jobA']);
  assert.equal(parkedOn(db, 2, NOW), null, 'a running process is work going on');
  assert.equal(parkedOn(db, 3, NOW), null, 'no scheduled job: stays Working');
  assert.ok(parkedOn(db, 4, NOW), 'a recurring routine carrying a standing container parks it too');
  assert.deepEqual(parkedOn(db, 4, NOW).dated, [], 'its routine is not a dated one-off');
  assert.equal(parkedOn(db, 5, NOW), null, 'a run of its check is under way: Working');
});

test('parked tasks leave the Working tab and count and show in Upcoming at their pick-up time', () => {
  const db = seed();
  const all = listTasks(db, { status: 'working' });
  const parked = all.map((t) => ({ t, p: parkedOn(db, t.id, NOW) })).filter((x) => x.p).map((x) => ({ ...x.t, parked: x.p }));
  const working = all.filter((t) => !parked.some((p) => p.id === t.id));
  const upcoming = [
    { id: 11, name: 'SC-179 publish return link', cron_job_id: 'jobA', next: NOW + 14 * DAY, tags: [] },
    { id: 12, name: 'Weekly outreach drafts', cron_job_id: 'jobR', next: NOW + 2 * DAY, tags: [] },
  ];
  const html = inboxHtml({ groups: { working, needs_you: [], waiting: [], done: [], review: [] }, counts: { working: working.length }, tab: 'working', optionsOf: () => [], nowOf: () => null, upcoming, parked, nowMs: NOW });
  const panel = (s, e) => html.slice(html.indexOf(`data-panel="${s}"`), e ? html.indexOf(`data-panel="${e}"`) : undefined);
  const work = panel('working', 'waiting');
  assert.doesNotMatch(work, /Link swap/);
  assert.doesNotMatch(work, /Approvals container/);
  assert.match(work, /Weekly update run/);
  assert.match(work, /Plain working task/);
  assert.match(work, /2 tasks pick up by themselves on a date: see Upcoming/);
  const count = Number(html.match(/id="tab-working"[^>]*>.*?<span class="tab-n">(\d+)<\/span>/)[1]);
  assert.equal(count, 3, 'the update run, the plain task and the task whose check is running');

  const up = panel('upcoming', 'runs');
  assert.match(up, /href="\/t\/SYS-1"[^>]*>.*Link swap.*Picks up by itself: 15 Dec: publish the return link/s);
  assert.doesNotMatch(up, /SC-179 publish return link/, 'its own dated one-off is replaced by the task row');
  assert.match(up, /Weekly outreach drafts/, 'a recurring routine keeps its own row');
  assert.match(up, /href="\/t\/SYS-4"/, 'the standing container shows at its routine\'s next run');
  const upCount = Number(html.match(/id="tab-upcoming"[^>]*>.*?<span class="tab-n">(\d+)<\/span>/)[1]);
  assert.equal(upCount, 3, 'routine row + two parked task rows');
});
