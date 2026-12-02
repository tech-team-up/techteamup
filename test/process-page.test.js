import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { createWorkers } from '../src/workers.js';
import { runPage, workerPage } from '../src/views.js';
import { quiet, setup } from './helpers.js';

// A background run (a script, a scheduler, any long command an agent starts and attaches by PID)
// showed only its title, a Running pill and how long it had run: the app could tell whether it
// was alive and nothing else. Its page now shows what it runs, its output,
// what it is running now and the steps of the Hermes runs it starts, like any task.

const PID = '3266319';
const startSec = (Date.now() - 40 * 60_000) / 1000;

function host({ alive = true, show = {} } = {}) {
  const procs = async (pids) => ({ now: Date.now() / 1000, procs: Object.fromEntries(pids.map((p) => [p, alive ? { alive: true, started_at: startSec, adapter: false, session_id: null } : { alive: false }])) });
  const asked = [];
  const procShow = async (pid, s) => {
    asked.push([pid, s]);
    if (show.found === false) return { now: Date.now() / 1000, alive, found: false };
    return { now: Date.now() / 1000, alive, found: true, started_at: startSec, command: 'python3 ~/.hermes/tmp/x/scheduler2.py', about: '', unit: 'x.service', output: [], now_running: [], runs: [], ...show };
  };
  return { procs, procShow, asked };
}

async function serve(t, h) {
  const ctx = setup();
  const workers = createWorkers({ db: ctx.db, adapter: ctx.adapter, log: quiet, procs: h.procs, procShow: h.procShow });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, workers, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  await ctx.tasks.create({ brand: 'SYS', project: 'Devserver', title: 'Parent', brief: 'b', start: false });
  return { ...ctx, workers, base: `http://127.0.0.1:${server.address().port}` };
}

const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ');

test('a running script shows what it runs, its output, what it runs now and refreshes itself', async (t) => {
  const h = host({ show: { about: 'Starts the prospects case after the reset, then the CRM case.', output: [{ name: 'scheduler.log', path: '~/.hermes/tmp/x/scheduler.log', mtime: Date.now() / 1000, size: 90, lines: ['12:45:58 scheduler2 start', '20:05:01 started prospects'] }], now_running: ['run_arm.py prospects-A', 'guard.py'] } });
  const { base, workers, db } = await serve(t, h);
  workers.attach('SYS-1', { kind: 'process', id: PID, title: 'Helper test scheduler 2' });
  db.prepare('UPDATE workers SET proc_start = ? WHERE n = 1').run(Math.round(startSec * 1000));
  const html = await (await fetch(`${base}/t/SYS-1/1`)).text();
  const page = text(html);
  assert.match(page, /What it runs/);
  assert.match(page, /Starts the prospects case after the reset/);
  assert.match(page, /python3 ~\/\.hermes\/tmp\/x\/scheduler2\.py/);
  assert.match(page, /Output · scheduler\.log/);
  assert.match(page, /20:05:01 started prospects/);
  assert.match(page, /Running now: run_arm\.py prospects-A, guard\.py/);
  assert.match(html, /data-worker-thread[^>]*data-live/);
  assert.match(html, /<pre data-tail/);
  // The host is asked about this process by its own start time (not a later one given the PID).
  assert.equal(h.asked[0][0], PID);
  assert.ok(Math.abs(h.asked[0][1] - startSec) < 1);
  const part = await (await fetch(`${base}/t/SYS-1/1/partial`)).json();
  assert.equal(part.live, true);
  assert.match(text(part.html), /20:05:01 started prospects/);
});

test('the Hermes runs a background job starts show their steps on its page and link to their own page', async (t) => {
  const h = host({ show: { runs: [{ session_id: '20261028_200501_aaaaaa', started_at: Date.now() / 1000 - 60 }] } });
  const { base, workers, db, adapter } = await serve(t, h);
  db.prepare("INSERT INTO runs (session_id, agent, title, started_at, last_active) VALUES (?, 'main', ?, ?, ?)").run('20261028_200501_aaaaaa', 'Prospects arm A', Date.now() / 1000 - 60, Date.now() / 1000);
  const now = new Date().toISOString();
  adapter.messagesBySession['20261028_200501_aaaaaa'] = [
    { role: 'user', content: 'Find UK business press contacts for the study.', timestamp: now },
    { role: 'assistant', content: 'Reading the brief first.', tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{"path":"/x/BRIEF.md"}' } }], timestamp: now },
    { role: 'tool', tool_call_id: 'c1', content: 'brief text', timestamp: now },
  ];
  workers.attach('SYS-1', { kind: 'process', id: PID, title: 'Scheduler' });
  db.prepare('UPDATE workers SET proc_start = ? WHERE n = 1').run(Math.round(startSec * 1000));
  const html = await (await fetch(`${base}/t/SYS-1/1`)).text();
  const code = db.prepare('SELECT link_code FROM run_links WHERE session_id = ?').get('20261028_200501_aaaaaa').link_code;
  assert.match(html, new RegExp(`href="/runs/${code}/prospects-arm-a-\\d{1,2}-[a-z]{3}"`));
  assert.match(text(html), /Run it started · .* Prospects arm A Running/);
  assert.match(text(html), /Reading the brief first|BRIEF\.md/);
  // That run's own page refreshes itself while it is going.
  const run = await (await fetch(`${base}/run/20261028_200501_aaaaaa`)).text();
  assert.match(run, /data-run-thread[^>]*data-live/);
  const part = await (await fetch(`${base}/run/20261028_200501_aaaaaa/partial`)).json();
  assert.equal(part.live, true);
  assert.match(part.top, /Running/);
});

test('a run it started reads Finished as soon as its process has gone, and its page opens before the runs sync has it', async (t) => {
  const h = host({ show: { runs: [{ session_id: 'local-abc123def456', started_at: Date.now() / 1000 - 30, alive: false }] } });
  const { base, workers, db, adapter } = await serve(t, h);
  const now = new Date().toISOString();
  adapter.messagesBySession['local-abc123def456'] = [{ role: 'user', content: 'List the folder.', timestamp: now }, { role: 'assistant', content: 'There are 3 files.', timestamp: now }];
  adapter.session = async (id) => {
    if (id !== 'local-abc123def456') throw Object.assign(new Error('404'), { status: 404 });
    return { id, source: 'oneshot', title: 'List the folder', started_at: Date.now() / 1000 - 30, ended_at: null };
  };
  workers.attach('SYS-1', { kind: 'process', id: PID, title: 'Scheduler' });
  db.prepare('UPDATE workers SET proc_start = ? WHERE n = 1').run(Math.round(startSec * 1000));
  const page = text(await (await fetch(`${base}/t/SYS-1/1`)).text());
  assert.match(page, /Run it started · .* Finished/);
  assert.doesNotMatch(page, /Run it started · [^·]*· [^ ]* Running/);
  const run = await fetch(`${base}/run/local-abc123def456`);
  assert.equal(run.status, 200);
  const runHtml = await run.text();
  assert.match(text(runHtml), /There are 3 files/);
  // Hermes records no end for a one-off run: its final reply ends it, so its page is not left Running.
  assert.doesNotMatch(runHtml, /data-run-thread[^>]*data-live/);
  assert.match(text(runHtml), /Done/);
  // While its last message still has a tool call pending it is going.
  adapter.messagesBySession['local-abc123def456'].push({ role: 'assistant', content: '', tool_calls: [{ id: 'c9', function: { name: 'terminal', arguments: '{}' } }], timestamp: now });
  assert.equal((await (await fetch(`${base}/run/local-abc123def456/partial`)).json()).live, true);
  assert.equal((await fetch(`${base}/run/local-nothere0000`)).status, 404);
});

test('a finished run keeps showing what the host noted; one that ended before anything was noted says so plainly', async (t) => {
  const h = host({ alive: false, show: { alive: false, found: false } });
  const { base, workers, db } = await serve(t, h);
  workers.attach('SYS-1', { kind: 'process', id: PID, title: 'Old run' });
  db.prepare("UPDATE workers SET proc_start = ?, status = 'finished', ended_at = ? WHERE n = 1").run(Math.round(startSec * 1000), Date.now());
  const page = text(await (await fetch(`${base}/t/SYS-1/1`)).text());
  assert.match(page, /ended before its output was being recorded/);
  assert.doesNotMatch(page, /What it runs/);
});

test('the host being unreachable leaves the page working with a plain line, not an error page', async (t) => {
  const h = host();
  h.procShow = async () => {
    throw new Error('process host answered exit 255');
  };
  const { base, workers, db } = await serve(t, h);
  workers.attach('SYS-1', { kind: 'process', id: PID, title: 'Scheduler' });
  db.prepare('UPDATE workers SET proc_start = ? WHERE n = 1').run(Math.round(startSec * 1000));
  const res = await fetch(`${base}/t/SYS-1/1`);
  assert.equal(res.status, 200);
  assert.match(text(await res.text()), /Could not read this run from the agent's host just now/);
});

test('a brief given on a later attach fills in the one it was attached without, and then shows instead of the command', async (t) => {
  const h = host();
  const { base, workers, db } = await serve(t, h);
  workers.attach('SYS-1', { kind: 'process', id: PID, title: 'Scheduler' });
  db.prepare('UPDATE workers SET proc_start = ? WHERE n = 1').run(Math.round(startSec * 1000));
  const again = workers.attach('SYS-1', { kind: 'process', id: PID, title: 'Scheduler', brief: 'Runs both arms of the prospects case at 20:05.' });
  assert.equal(again.already, true);
  workers.attach('SYS-1', { kind: 'process', id: PID, title: 'Scheduler', brief: 'A different brief' });
  assert.equal(db.prepare('SELECT brief FROM workers WHERE n = 1').get().brief, 'Runs both arms of the prospects case at 20:05.');
  const page = text(await (await fetch(`${base}/t/SYS-1/1`)).text());
  assert.match(page, /Brief it was given Runs both arms/);
  assert.doesNotMatch(page, /What it runs/);
});

test('views: output keeps its lines escaped and in order; other kinds of worker are unchanged', () => {
  const task = { ref: 'SYS-1', title: 'Parent' };
  const w = { n: 1, kind: 'process', title: 'Job', status: 'finished', started_at: Date.now() - 60_000, ended_at: Date.now(), brief: '' };
  const html = workerPage({ task, w, items: [], proc: { found: true, command: 'node x.js', output: [{ name: 'x.log', lines: ['<b>one</b>', 'two'] }], runs: [] }, started: [] });
  assert.match(html, /<span class="ln">&lt;b&gt;one&lt;\/b&gt;<\/span><span class="ln">two<\/span>/);
  const helper = workerPage({ task, w: { ...w, kind: 'hermes_subagent' }, items: [], proc: null, started: [] });
  assert.doesNotMatch(helper, /What it runs|Output ·/);
  const done = runPage({ type: { id: null, name: 'R' }, run: { session_id: 's', started_at: Date.now() / 1000 - 9000, ended_at: Date.now() / 1000 - 8000 }, items: [] });
  assert.doesNotMatch(done, /data-live/);
});
