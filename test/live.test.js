import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCronSync, quickSignature } from '../src/cronsync.js';
import { createLabeller } from '../src/labeller.js';
import { createWorkers } from '../src/workers.js';
import { getTask } from '../src/db.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { jobIdFromSession } from '../src/agents/hermes/index.js';
import { setup, quiet } from './helpers.js';

// A Hermes stand-in for scheduled jobs: one job and the cron sessions it has run.
function cronHermes(adapter) {
  const nowSec = Math.floor(Date.now() / 1000);
  const state = {
    jobs: [{ id: 'abc123', name: 'Daily check', enabled: true, state: 'scheduled', schedule_display: '0 9 * * *', last_run_at: null, last_status: null, next_run_at: '2026-10-22T09:00:00+00:00' }],
    sessions: [],
    calls: { jobs: 0, sessions: 0 },
  };
  adapter.jobs = async () => {
    state.calls.jobs++;
    return state.jobs.map((j) => ({ ...j }));
  };
  adapter.jobRuns = async (limit, offset) => {
    state.calls.sessions++;
    const all = [...state.sessions].sort((a, b) => b.last_active - a.last_active);
    return { data: all.slice(offset, offset + limit).map((s) => ({ ...s, job_id: jobIdFromSession(s.id) })), has_more: offset + limit < all.length };
  };
  adapter.jobOfSession = jobIdFromSession;
  adapter.lastMessage = async () => ({ role: 'assistant', content: 'All good.' });
  adapter.messages = async () => [];
  state.run = (stamp = '20261021_120000') => {
    const s = { id: `cron_abc123_${stamp}`, started_at: nowSec, ended_at: null, last_active: nowSec, title: 'Daily check', message_count: 1 };
    state.sessions.push(s);
    return s;
  };
  return state;
}

test('cron sync reports which routines changed, and nothing when nothing moved', async () => {
  const { db, adapter, tasks } = setup();
  const cron = cronHermes(adapter);
  const seen = [];
  const sync = createCronSync({ db, adapter, log: quiet, onChange: (ids) => seen.push(ids) });
  await sync.syncAll();
  assert.ok(seen.at(-1).includes('abc123'), 'a new job is a change');
  seen.length = 0;
  await sync.syncAll();
  assert.deepEqual(seen, [], 'an unchanged sync is silent');

  const run = cron.run();
  await sync.syncAll();
  assert.deepEqual(seen.pop(), ['abc123'], 'a new run is a change');
  await sync.syncAll();
  assert.deepEqual(seen, [], 'the same running run again is silent');

  run.ended_at = run.last_active + 5;
  run.message_count = 3;
  cron.jobs[0].last_run_at = '2026-10-21T12:00:05+00:00';
  cron.jobs[0].last_status = 'ok';
  await sync.syncAll();
  assert.deepEqual(seen.pop(), ['abc123'], 'the run ending is a change');
  const row = db.prepare('SELECT ended_at, checked, final_text FROM cron_runs WHERE session_id = ?').get(run.id);
  assert.equal(row.checked, 1);
  assert.equal(row.final_text, 'All good.');
  await sync.syncAll();
  assert.deepEqual(seen, []);
  tasks.stop();
});

test('a cron sync reads only as far back as the last one, and misses no run', async () => {
  const { db, adapter, tasks } = setup();
  const cron = cronHermes(adapter);
  const sync = createCronSync({ db, adapter, log: quiet });
  const nowSec = Math.floor(Date.now() / 1000);
  const add = (n, ago, more = {}) => cron.sessions.push({ id: `cron_abc123_20261021_${String(n).padStart(6, '0')}`, started_at: nowSec - ago, ended_at: nowSec - ago, last_active: nowSec - ago, title: 'Daily check', message_count: 1, ...more });
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM cron_runs').get().n;
  for (let i = 0; i < 430; i++) add(i, 60 + i * 120);
  await sync.syncRuns();
  assert.equal(count(), 0, 'runs of a job the app does not know are left out');
  await sync.syncJobs();
  db.prepare("DELETE FROM meta WHERE key = 'cron_cursor'").run();
  await sync.syncRuns();
  assert.equal(count(), 430, 'the first sync reads the whole history');

  const asked = [];
  const read = adapter.jobRuns;
  adapter.jobRuns = async (limit, offset) => {
    asked.push([limit, offset]);
    const page = await read(limit, offset);
    return { ...page, data: [...page.data, { id: 'cron_abc123_20250101_000000', job_id: 'abc123', pinned: 1, started_at: nowSec, last_active: nowSec, message_count: 1 }] };
  };
  add(900, 0);
  await sync.syncRuns();
  assert.ok(db.prepare("SELECT 1 FROM cron_runs WHERE session_id = 'cron_abc123_20261021_000900'").get(), 'the new run is in');
  assert.deepEqual(asked, [[50, 0]], 'one small page, a fresh pinned run after it changes nothing');

  asked.length = 0;
  for (let i = 0; i < 120; i++) add(1000 + i, 0);
  cron.sessions.find((s) => s.id.endsWith('_000900')).last_active = 1; // an odd row does not end the read early
  await sync.syncRuns();
  assert.equal(count(), 430 + 1 + 1 + 120, 'a burst wider than a page is read in full');
  assert.deepEqual(asked, [[50, 0], [50, 50], [50, 100]]);
  tasks.stop();
});

test('the quick check only runs a full sync when the job list or newest runs moved', async () => {
  const { db, adapter, tasks } = setup();
  const cron = cronHermes(adapter);
  const seen = [];
  const sync = createCronSync({ db, adapter, log: quiet, onChange: (ids) => seen.push(ids) });
  await sync.syncAll();
  seen.length = 0;
  assert.equal(await sync.quickCheck(), false, 'the first look only sets the baseline');
  assert.equal(await sync.quickCheck(), false, 'nothing moved');
  const before = cron.calls.sessions;
  assert.equal(await sync.quickCheck(), false);
  assert.equal(cron.calls.sessions - before, 1, 'an idle quick check is one small sessions read');

  cron.run();
  assert.equal(await sync.quickCheck(), true, 'a run starting triggers a sync');
  assert.deepEqual(seen.pop(), ['abc123']);
  assert.equal(await sync.quickCheck(), false);

  cron.jobs[0].last_run_at = '2026-10-21T12:00:05+00:00';
  assert.equal(await sync.quickCheck(), true, 'a job finishing triggers a sync');
  assert.deepEqual(seen.pop(), ['abc123']);

  cron.jobs[0].enabled = false;
  assert.equal(await sync.quickCheck(), true, 'a job paused triggers a sync');
  assert.equal(db.prepare("SELECT enabled FROM task_types WHERE cron_job_id = 'abc123'").get().enabled, 0);
  tasks.stop();
});

test('the quick signature ignores job order and changes with a run\'s progress', () => {
  const a = { id: 'a', last_run_at: 'x' };
  const b = { id: 'b', last_run_at: 'y' };
  assert.equal(quickSignature([a, b]), quickSignature([b, a]));
  const s = { id: 'cron_a_1', ended_at: null, last_active: 1, message_count: 1 };
  assert.notEqual(quickSignature([a], [s]), quickSignature([a], [{ ...s, message_count: 2 }]));
  assert.notEqual(quickSignature([a]), quickSignature([{ ...a, latest_execution: { id: 'e1', status: 'running' } }]));
});

test('a sync asked for while one is going runs straight after it', async () => {
  const { db, adapter, tasks } = setup();
  const cron = cronHermes(adapter);
  const sync = createCronSync({ db, adapter, log: quiet });
  const first = sync.syncAll();
  cron.run();
  sync.syncAll();
  await first;
  assert.equal(cron.calls.jobs, 2, 'the second request ran after the first, not alongside or never');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM cron_runs WHERE cron_job_id = 'abc123'").get().n, 1);
  tasks.stop();
});

test('routine changes reach every page once and each task watching that job', async () => {
  const { db, adapter, tasks } = setup();
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent' });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Watching', brief: 'b', start: false });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Not watching', brief: 'b', start: false });
  workers.attach('SYS-1', { kind: 'cron_job', id: 'abc123', title: 'Watch' });
  const any = [];
  const one = [];
  const two = [];
  tasks.hub.on('any', (m) => any.push(m));
  tasks.hub.on(`task:${getTask(db, 'SYS-1').id}`, (m) => one.push(m));
  tasks.hub.on(`task:${getTask(db, 'SYS-2').id}`, (m) => two.push(m));
  tasks.routinesChanged(['abc123']);
  assert.deepEqual(any, [{ type: 'routine', jobs: ['abc123'] }]);
  assert.deepEqual(one, [{ type: 'task' }]);
  assert.deepEqual(two, []);
  tasks.stop();
});

test('a task filed without starting shows in open lists at once', async () => {
  const { tasks } = setup();
  const any = [];
  tasks.hub.on('any', (m) => any.push(m.type));
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Filed from chat', brief: 'b', start: false });
  assert.deepEqual(any, ['task']);
  tasks.stop();
});

test('freshly worded steps tell the page showing that session', async () => {
  const { db, adapter, tasks } = setup();
  adapter.messages = async () => [
    { role: 'assistant', content: '', tool_calls: JSON.stringify([{ id: 'c1', function: { name: 'terminal', arguments: '{"command":"ls"}' } }]) },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
  ];
  adapter.complete = async () => '{"steps":[{"from":0,"to":0,"label":"Listed the files"}]}';
  const done = [];
  const labeller = createLabeller({ db, adapter, log: quiet, onLabelled: (sid) => done.push(sid) });
  labeller.request('sess_1', 'ctx', {});
  for (let i = 0; i < 50 && !done.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(done, ['sess_1']);
  tasks.stop();
});

test('the job list includes paused jobs, so a paused routine is not taken for removed', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return { ok: true, text: async () => JSON.stringify({ jobs: [{ id: 'p1', enabled: false, state: 'paused' }] }) };
  };
  const jobs = await createHermes({ url: 'https://h.test', key: 'k', fetchImpl }).jobs();
  assert.match(urls[0], /\/api\/jobs\?include_disabled=true$/);
  assert.equal(jobs.length, 1);
});

test('a scheduled check still going reads as running, not as a quiet check', async () => {
  const { checkEntries } = await import('../src/views.js');
  const base = { session_id: 'cron_abc123_20261021_120000', started_at: 1792584000 };
  assert.match(checkEntries([{ ...base, ended_at: null, checked: 0 }])[0].html, /check:<\/a> running/);
  assert.match(checkEntries([{ ...base, ended_at: 1792584010, checked: 0 }])[0].html, /running/);
  assert.match(checkEntries([{ ...base, ended_at: 1792584010, checked: 1, final_text: '[SILENT]' }])[0].html, /1 quiet check/);
  assert.match(checkEntries([{ ...base, ended_at: 1792584010, checked: 1, final_text: 'All good.' }])[0].html, /All good\./);
});
