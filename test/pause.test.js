import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, listTasks, needsCounts, statusCounts } from '../src/db.js';
import { createApp } from '../src/server.js';
import { createWorkers } from '../src/workers.js';
import { dueReason } from '../src/stale.js';
import { appNudge } from '../src/timeline.js';
import { asksToPause, delayChoices, isPaused, parseUntil, pauseLabel } from '../src/pause.js';
import { pauseForm } from '../src/views.js';
import { quiet, setup, tick, until, WAIT } from './helpers.js';

// The fake Hermes can stop runs, pause scheduled jobs and give a session's last message.
function withStops(ctx) {
  const h = ctx.adapter;
  h.stops = [];
  h.jobCalls = [];
  h.last = {};
  h.stopRun = async (id) => {
    h.stops.push(id);
    h.status[id] = { status: 'cancelled' };
    return { run_id: id, status: 'stopping' };
  };
  h.pauseJob = async (id) => h.jobCalls.push(['pause', id]);
  h.resumeJob = async (id) => h.jobCalls.push(['resume', id]);
  h.lastMessage = async (sid) => h.last[sid] || null;
  return ctx;
}
const end = (h, id, status = 'completed') => (h.status[id] = { status });
const kinds = (db, taskId) => db.prepare('SELECT kind, status FROM task_runs WHERE task_id = ? ORDER BY created_at, rowid').all(taskId);

test('pausing mid-turn stops the turn, then a stop-only run stops helpers and workers; nothing else starts until it resumes', async (t) => {
  const { db, adapter, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Build the thing', brief: 'Do it' });
  const task = getTask(db, 'SC-1');
  assert.equal(adapter.runs.length, 1);
  // A helper the turn started is still going.
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at) VALUES (?, 1, 'hermes_subagent', 'child_1', 'Research the prices', '', 'running', ?, ?)").run(task.id, Date.now(), Date.now());
  const r = tasks.pause('SC-1', { note: 'pause this please' });
  assert.ok(r.paused);
  assert.match(r.paused.label, /^Paused since today /);
  assert.match(r.stopping, /the turn going now.*1 worker.*Research the prices/);
  // Held tasks are out of Working, counted as held (not as Waiting), and nothing reviews them.
  assert.deepEqual(listTasks(db, { status: 'working', snoozed: false }), []);
  assert.equal(statusCounts(db).held, 1);
  assert.equal(statusCounts(db).waiting, 0);
  assert.equal(dueReason(db, getTask(db, 'SC-1'), { now: Date.now() + 10 * 3600_000 }), null);
  // The going turn is interrupted straight after the pause answered.
  await until(() => adapter.stops.includes('run_1'));
  // Then a stop-only run goes in the task's own session, listing the worker to stop.
  await until(() => adapter.runs.length === 2);
  const stopRun = adapter.runs[1];
  assert.equal(stopRun.sessionId, task.session_id);
  assert.match(stopRun.input, /^\[TechTeamUp\] Paused by the owner until they resume it\. Their words: "pause this please"\. STOP ALL WORK/);
  assert.match(stopRun.input, /delegate_task action="list", then action="stop"/);
  assert.match(stopRun.input, /SC-1\/1 "Research the prices" \(hermes_subagent, id child_1\)/);
  assert.equal(appNudge(stopRun.input), 'Paused: asked Assistant to stop everything going on for it');
  // Its reply is kept as the note of what was in progress.
  adapter.last[task.session_id] = { role: 'assistant', content: 'Was pricing the stands. Stopped the price research helper.' };
  db.prepare("UPDATE workers SET status = 'finished', ended_at = ? WHERE task_id = ?").run(Date.now(), task.id);
  end(adapter, 'run_2');
  await until(() => kinds(db, task.id).every((k) => k.status !== 'running'));
  await until(() => /Was pricing the stands/.test(getTask(db, 'SC-1').paused_note || ''));
  await tick(80);
  // No nudge, retry, results turn or review while it is paused.
  assert.equal(adapter.runs.length, 2);
  assert.equal(await tasks.resumeForWorkers(task.id, { kind: 'worker', ended: [{ n: 1, title: 'x' }] }), false);
  assert.equal(await tasks.review('SC-1'), null);
  await assert.rejects(tasks.startRun(getTask(db, 'SC-1'), 'nudge', 'x'), /paused/);
  assert.equal(getTask(db, 'SC-1').status, 'working');
  // Resume: it carries on in the same session, told what was going on.
  const back = await tasks.resumeTask('SC-1');
  assert.equal(back.paused, undefined);
  await until(() => adapter.runs.length === 3);
  assert.match(adapter.runs[2].input, /^\[TechTeamUp\] Resumed: the owner resumed this task, so carry on/);
  assert.match(adapter.runs[2].input, /Your note at the pause: Was pricing the stands/);
  assert.match(adapter.runs[2].input, /"Research the prices"/);
  assert.equal(appNudge(adapter.runs[2].input), 'Resumed, so asked Assistant to carry on');
  assert.deepEqual(kinds(db, task.id).map((k) => k.kind), ['start', 'pause', 'resume']);
});

test('a delay stops the work now and carries on by itself when it ends; its scheduled checks pause and come back', async (t) => {
  const { db, adapter, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Watch the listing', brief: 'Do it', start: false });
  const task = getTask(db, 'SC-1');
  db.prepare("INSERT INTO task_types (name, cron_job_id, enabled) VALUES ('Listing check', 'job_9', 1)").run();
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at) VALUES (?, 1, 'cron_job', 'job_9', 'Daily listing check', '', 'scheduled', ?, ?)").run(task.id, Date.now(), Date.now());
  tasks.update('SC-1', { status: 'waiting', ...WAIT(), summary: 'Waiting on the directory', check_at: new Date(Date.now() + 3600_000).toISOString() });
  const at = Date.now() + 2 * 3600_000;
  const r = tasks.pause('SC-1', { until: new Date(at).toISOString() });
  assert.match(r.paused.label, /^Delayed until /);
  await until(() => adapter.jobCalls.length === 1);
  assert.deepEqual(adapter.jobCalls[0], ['pause', 'job_9']);
  // Waiting with nothing running: nothing to stop with a run.
  await tick(400);
  assert.equal(adapter.runs.length, 0);
  // Before its time nothing wakes; after, it resumes by itself.
  assert.equal(await tasks.wakePaused(at - 1000), 0);
  assert.ok(isPaused(getTask(db, 'SC-1')));
  assert.equal(await tasks.wakePaused(at + 1000), 1);
  assert.ok(!isPaused(getTask(db, 'SC-1')));
  assert.deepEqual(adapter.jobCalls[1], ['resume', 'job_9']);
  assert.equal(getTask(db, 'SC-1').status, 'waiting');
});

test('a delayed working task gets a carry-on turn when the delay ends, saying so', async (t) => {
  const { db, adapter, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Write it', brief: 'Do it' });
  const at = Date.now() + 3600_000;
  tasks.pause('SC-1', { until: new Date(at).toISOString() });
  await until(() => adapter.runs.length === 2);
  end(adapter, 'run_2');
  await until(() => !tasks.activeRun(getTask(db, 'SC-1').id));
  await tick(50);
  await tasks.wakePaused(at + 1);
  await until(() => adapter.runs.length === 3);
  assert.match(adapter.runs[2].input, /^\[TechTeamUp\] Resumed: The delay the owner set has ended/);
  assert.equal(appNudge(adapter.runs[2].input), 'The delay ended, so asked Assistant to carry on');
});

test('a message asking to stop or hold off cuts the going turn short and goes straight in', async (t) => {
  const { db, adapter, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Send the emails', brief: 'Do it' });
  const plain = await tasks.message('SC-1', 'Also cc Chris');
  assert.equal(plain.queued, true);
  await tick(50);
  assert.deepEqual(adapter.stops, []); // an ordinary message waits for the turn, as before
  const r = await tasks.message('SC-1', "Hold off on sending until Monday, don't send anything today");
  await until(() => adapter.stops.includes('run_1'));
  // The interrupted turn's end starts the waiting messages at once, and is not logged as a fault.
  await until(() => adapter.runs.length === 2);
  assert.match(adapter.runs[1].input, /Also cc Chris\n\nHold off on sending until Monday/);
  assert.ok(r);
  assert.equal(isPaused(getTask(db, 'SC-1')), false); // only a part was held; the task itself carries on
});

test("a message on a paused task resumes it, and the owner's words are the next turn", async (t) => {
  const { db, adapter, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Do it', brief: 'Do it' });
  tasks.pause('SC-1');
  await until(() => adapter.runs.length === 2);
  end(adapter, 'run_2');
  await until(() => !tasks.activeRun(getTask(db, 'SC-1').id));
  await tick(50);
  await tasks.message('SC-1', 'Carry on now please');
  assert.equal(isPaused(getTask(db, 'SC-1')), false);
  await until(() => adapter.runs.length === 3);
  assert.equal(adapter.runs[2].input, 'Carry on now please');
});

test('resuming while the stop-only run is still going carries on as soon as it ends', async (t) => {
  const { adapter, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Do it', brief: 'Do it' });
  tasks.pause('SC-1');
  await until(() => adapter.runs.length === 2);
  await tasks.resumeTask('SC-1');
  await tick(50);
  assert.equal(adapter.runs.length, 2);
  end(adapter, 'run_2');
  await until(() => adapter.runs.length === 3);
  assert.match(adapter.runs[2].input, /^\[TechTeamUp\] Resumed:/);
});

test('a paused question leaves Needs you and asks nothing; resuming it puts it back without a run', async (t) => {
  const { db, adapter, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Pick', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Pick one', options: ['A', 'B'] });
  assert.equal(needsCounts(db).total, 1);
  tasks.pause('SC-1');
  assert.equal(needsCounts(db).total, 0);
  await tick(400);
  assert.equal(adapter.runs.length, 0);
  await tasks.resumeTask('SC-1');
  assert.equal(needsCounts(db).total, 1);
  assert.equal(getTask(db, 'SC-1').needs, 'Pick one');
  await tick(50);
  assert.equal(adapter.runs.length, 0);
});

test('a task paused before its first run starts it when it resumes', async (t) => {
  const { db, adapter, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Later', brief: 'Do it', start: false });
  db.prepare("UPDATE tasks SET start_pending = 1 WHERE ref = 'SC-1'").run();
  tasks.pause('SC-1');
  tasks.resume(); // a restart while paused starts nothing
  await tick(400);
  assert.ok(adapter.runs.every((r) => !/^Do it$/.test(r.input)));
  const n = adapter.runs.length;
  await tasks.resumeTask('SC-1');
  await until(() => adapter.runs.length > n);
  assert.equal(adapter.runs[adapter.runs.length - 1].input, 'Do it');
});

test('pause refusals say what is wrong', async (t) => {
  const { tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'X', brief: 'b', start: false });
  assert.throws(() => tasks.pause('SC-1', { until: new Date(Date.now() - 60_000).toISOString() }), /in the past/);
  assert.throws(() => tasks.pause('SC-1', { until: '2026-10-27 09:00' }), /timezone/);
  assert.throws(() => tasks.pause('SC-9'), /No task SC-9/);
});

test('delay times: quick choices at 8am UK, picker values read as UK time', () => {
  const at = Date.parse('2026-10-24T17:00:00Z'); // Saturday 18:00 BST
  const c = Object.fromEntries(delayChoices(at).map((x) => [x.key, new Date(x.at).toISOString()]));
  assert.equal(c.hour, '2026-10-24T18:00:00.000Z');
  assert.equal(c.tomorrow, '2026-10-25T08:00:00.000Z'); // the clocks go back that night
  assert.equal(c.monday, '2026-10-26T08:00:00.000Z');
  assert.equal(new Date(parseUntil('2026-07-01T09:30', at)).toISOString(), '2026-07-01T08:30:00.000Z');
  assert.equal(parseUntil('', at), null);
  assert.equal(pauseLabel({ status: 'working', paused_at: at, paused_until: Date.parse('2026-10-26T08:00:00Z') }, at), 'Delayed until Mon 26 Oct 08:00');
  // More than a year off, the day alone would read as this year's.
  assert.equal(pauseLabel({ status: 'working', paused_at: at, paused_until: Date.parse('2028-01-04T08:00:00Z') }, at), 'Delayed until Tue 4 Jan 2028 08:00');
  assert.ok(asksToPause('Pause this'));
  assert.ok(asksToPause('hold off on the email till Monday'));
  assert.ok(asksToPause('Stop!'));
  assert.ok(!asksToPause('Also cc Chris'));
  assert.ok(!asksToPause('Looks good, carry on'));
});

test('the task page has Pause and Delay; a held task shows until when, what it was doing, and Resume', async (t) => {
  const ctx = withStops(setup());
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  await ctx.tasks.create({ brand: 'SC', title: 'Do it', brief: 'Do it', start: false });
  let page = await (await fetch(`${base}/t/SC-1`)).text();
  assert.match(page, /<form class="pause" method="post" action="\/t\/SC-1\/pause"/);
  assert.match(page, />Tomorrow 8am</);
  assert.match(page, /type="datetime-local" name="at"/);
  const r = await fetch(`${base}/t/SC-1/pause`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ pause: 'on', until: 'tomorrow' }) });
  assert.equal(r.status, 200);
  assert.match((await r.json()).paused.label, /^Delayed until tomorrow 08:00/);
  page = await (await fetch(`${base}/t/SC-1`)).text();
  assert.match(page, /Delayed until tomorrow 08:00\. It carries on by itself then\./);
  assert.match(page, /value="off">Resume now</);
  const home = await (await fetch(`${base}/inbox?tab=waiting`)).text();
  assert.match(home.split('data-panel="waiting"')[1].split('</section>')[0], /Delayed until tomorrow 08:00/);
  const bad = await fetch(`${base}/t/SC-1/pause`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ pause: 'on', until: 'at' }) });
  assert.equal(bad.status, 400);
  const off = await fetch(`${base}/t/SC-1/pause`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ pause: 'off' }) });
  assert.equal(off.status, 200);
  assert.ok(!isPaused(getTask(ctx.db, 'SC-1')));
  assert.equal(pauseForm({ ref: 'X-1', status: 'done' }), '');
});

test('resuming a held task that is now on Needs you or Ready for review starts no turn', async (t) => {
  const { db, adapter, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Do it', brief: 'Do it' });
  tasks.pause('SC-1');
  await until(() => adapter.runs.length === 2);
  end(adapter, 'run_2');
  await until(() => !tasks.activeRun(getTask(db, 'SC-1').id));
  tasks.update('SC-1', { status: 'review', result: 'Built', purpose: 'For testing' });
  await tasks.resumeTask('SC-1');
  await tick(80);
  assert.equal(adapter.runs.length, 2);
  assert.equal(getTask(db, 'SC-1').status, 'review');
  assert.ok(!isPaused(getTask(db, 'SC-1')));
});

test("helpers' results and workers that ended while it was held never wake it after it resumes", async (t) => {
  const { db, adapter, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Do it', brief: 'Do it' });
  const task = getTask(db, 'SC-1');
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at) VALUES (?, 1, 'hermes_subagent', 'child_1', 'Helper', '', 'running', ?, ?)").run(task.id, Date.now(), Date.now());
  tasks.pause('SC-1');
  await until(() => adapter.runs.length === 2);
  end(adapter, 'run_2');
  await until(() => !tasks.activeRun(task.id));
  // The stopped helper's partial result lands, and it ends, while the task is held.
  const landed = Date.now() / 1000;
  adapter.recentMessages = async () => [{ role: 'user', content: '[ASYNC DELEGATION BATCH COMPLETE — deleg_1] results', timestamp: landed }];
  db.prepare("UPDATE workers SET status = 'finished', ended_at = ? WHERE task_id = ?").run(Date.now() - 4 * 60_000, task.id);
  const workers = createWorkers({ db, adapter, log: quiet });
  assert.equal(await workers.pending(getTask(db, 'SC-1')), null);
  tasks.update('SC-1', { status: 'review', result: 'r', purpose: 'p' });
  await tick(5);
  await tasks.resumeTask('SC-1');
  assert.equal(await workers.pending(getTask(db, 'SC-1')), null);
});

test('sending a paused task for review lifts the pause so it shows in the review queue, with no turn', async (t) => {
  const { db, adapter, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Reply to the client', brief: 'Do it' });
  tasks.pause('SC-1', { note: 'I need to speak to Jordan first' });
  await until(() => adapter.runs.length === 2);
  end(adapter, 'run_2');
  await until(() => !tasks.activeRun(getTask(db, 'SC-1').id));
  assert.equal(listTasks(db, { status: 'review', snoozed: false }).length, 0);
  const r = tasks.update('SC-1', { status: 'review', result: 'Sent from the other task', purpose: 'Client answered' });
  assert.match(r.pause_lifted, /pause is lifted/);
  await until(() => !isPaused(getTask(db, 'SC-1')));
  await tick(80);
  assert.equal(adapter.runs.length, 2);
  assert.equal(getTask(db, 'SC-1').status, 'review');
  assert.deepEqual(listTasks(db, { status: 'review', snoozed: false }).map((x) => x.ref), ['SC-1']);
  // A paused task going to Waiting or Working keeps its pause.
  await tasks.create({ brand: 'SC', title: 'Other', brief: 'Do it' });
  tasks.pause('SC-2', { note: 'hold' });
  await until(() => adapter.runs.length === 4);
  end(adapter, 'run_4');
  await until(() => !tasks.activeRun(getTask(db, 'SC-2').id));
  tasks.update('SC-2', { summary: 'still held' });
  await tick(40);
  assert.ok(isPaused(getTask(db, 'SC-2')));
});

test("a pause while the task's agent can't be reached stops the turn once it answers, then stops the rest", async (t) => {
  const { db, adapter, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Build the thing', brief: 'Do it' });
  const task = getTask(db, 'SC-1');
  const stop = adapter.stopRun;
  let tries = 0;
  adapter.stopRun = async (id) => {
    if (++tries < 4) throw Object.assign(new Error('fetch failed'), { unreachable: true, status: 599 });
    return stop(id);
  };
  tasks.pause('SC-1');
  await until(() => adapter.stops.includes('run_1'));
  assert.equal(tries, 4);
  await until(() => adapter.runs.length === 2);
  assert.match(adapter.runs[1].input, /STOP ALL WORK/);
  assert.deepEqual(kinds(db, task.id).map((k) => k.kind), ['start', 'pause']);
});

test('a stop still being asked for is dropped when the task is resumed', async (t) => {
  const { db, adapter, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Build the thing', brief: 'Do it' });
  let tries = 0;
  adapter.stopRun = async () => {
    tries++;
    throw Object.assign(new Error('fetch failed'), { unreachable: true, status: 599 });
  };
  tasks.pause('SC-1');
  await until(() => tries >= 2);
  await tasks.resumeTask('SC-1');
  await tick(200);
  const then = tries;
  await tick(400);
  assert.equal(tries, then);
  assert.equal(kinds(db, getTask(db, 'SC-1').id)[0].status, 'running');
});
