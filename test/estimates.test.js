import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { createWorkers } from '../src/workers.js';
import { createEstimates, fromHistory, BIAS_MIN } from '../src/estimates.js';
import { progressOf, progressBox } from '../public/progress.js';
import { taskRow, setEstimateOf, progressWhy, byFinish, inboxHtml } from '../src/views.js';
import { setup, until, tick } from './helpers.js';
import { appNudge } from '../src/timeline.js';

// How far a Working task is and when it should be back with the owner: spells of Working kept by
// triggers, the agent's own estimate (corrected by how its past ones turned out) and history when it
// has given none.

const quiet = { log() {}, error() {} };
const MIN = 60_000;
const spells = (db, ref) => db.prepare('SELECT s.* FROM spells s JOIN tasks t ON t.id = s.task_id WHERE t.ref = ? ORDER BY s.id').all(ref);

test('a spell opens when a task starts Working, closes when it leaves, and a reply opens the next', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Price list', brief: 'b', start: false });
  let s = spells(db, 'SC-1');
  assert.equal(s.length, 1);
  assert.equal(s[0].kind, 'new');
  assert.equal(s[0].ended_at, null);
  tasks.update('SC-1', { status: 'needs_you', summary: 's', needs: 'Pick one', options: ['A', 'B'] });
  s = spells(db, 'SC-1');
  assert.equal(s[0].end_status, 'needs_you');
  assert.ok(s[0].ended_at >= s[0].started_at);
  db.prepare("UPDATE tasks SET status = 'working', updated_at = ? WHERE ref = 'SC-1'").run(Date.now());
  s = spells(db, 'SC-1');
  assert.equal(s.length, 2);
  assert.equal(s[1].kind, 'reply');
  assert.equal(s[1].ended_at, null);
});

test('a pause closes the spell (not counted) and resuming opens a fresh one', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Pause me', brief: 'b', start: false });
  db.prepare("UPDATE tasks SET paused_at = ? WHERE ref = 'SC-1'").run(Date.now());
  assert.equal(spells(db, 'SC-1')[0].end_status, 'paused');
  db.prepare("UPDATE tasks SET paused_at = NULL WHERE ref = 'SC-1'").run();
  const s = spells(db, 'SC-1');
  assert.equal(s.length, 2);
  assert.equal(s[1].ended_at, null);
});

test('the agent estimate drives the finish time; steps drive the percentage; bad values are refused whole', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Build it', brief: 'b', start: false });
  const est = createEstimates(db);
  const task = getTask(db, 'SC-1');
  est.record(task, { minutes: 30 });
  let v = est.view(task);
  assert.equal(v.source, 'agent');
  assert.ok(Math.abs(v.end - (Date.now() + 30 * MIN)) < 5000);
  est.record(task, { steps_done: 2, steps_total: 8 });
  v = est.view(task);
  assert.equal(v.stepsPct, 25);
  assert.ok(Math.abs(v.end - (Date.now() + 30 * MIN)) < 5000, 'steps alone keep the last time');
  assert.throws(() => est.record(task, { minutes: -5 }), (e) => /^Nothing in this update was applied/.test(e.message));
  assert.throws(() => est.record(task, { steps_done: 9, steps_total: 8 }), (e) => /steps_done and steps_total/.test(e.message));
  tasks.update('SC-1', { status: 'needs_you', summary: 's', needs: 'Pick', options: ['A', 'B'] });
  assert.equal(est.view(getTask(db, 'SC-1')), null, 'nothing shown once it is back with the owner');
  assert.equal(est.record(getTask(db, 'SC-1'), { minutes: 10 }).recorded, false);
});

test('once enough of its estimates are checked, the agent estimate is shown corrected by how they ran', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Now', brief: 'b', start: false });
  const now = Date.now();
  // Past spells where the agent said 10 minutes and the work took 20.
  const addSpell = db.prepare("INSERT INTO spells (task_id, kind, started_at, ended_at, end_status) VALUES (1, 'reply', ?, ?, 'review')");
  const addEst = db.prepare("INSERT INTO estimates (spell_id, source, made_at, end_at) VALUES (?, 'agent', ?, ?)");
  for (let i = 0; i < BIAS_MIN; i++) {
    const start = now - (i + 2) * 3600_000;
    const id = addSpell.run(start, start + 20 * MIN).lastInsertRowid;
    addEst.run(id, start, start + 10 * MIN);
  }
  const est = createEstimates(db);
  const task = getTask(db, 'SC-1');
  est.record(task, { minutes: 15 });
  const v = est.view(task);
  assert.equal(v.factor, 2);
  assert.ok(Math.abs(v.end - (Date.now() + 30 * MIN)) < 5000, '15 minutes shown as 30');
  assert.match(progressWhy(v), /estimate, shown at 2 times because its last 10 took longer than it said\./);
  assert.match(progressWhy({ ...v, factor: 0.3 }), /estimate, shown at 0\.3 times because its last 10 took less time than it said\./);
  const r = est.report({ days: 30 });
  assert.equal(r.correction.applied, true);
  assert.equal(r.agent.raw.n, BIAS_MIN);
  assert.equal(r.agent.raw.median_ratio, 2);
});

test('with no agent estimate, history of the same kind of work gives one that moves on as time passes', () => {
  const d = [5, 10, 20, 30, 40, 60, 90, 120, 240, 600].map((m) => m * MIN);
  const fresh = fromHistory(d, 0);
  assert.equal(fresh.total, 60 * MIN);
  const later = fromHistory(d, 35 * MIN);
  assert.equal(later.total, 120 * MIN, 'after 35 minutes, the middle of the ones that ran at least that long');
  const beyond = fromHistory(d, 300 * MIN);
  assert.equal(beyond.beyond, true);
  const tail = fromHistory([...Array(40)].map((_, i) => (i < 32 ? 30 : 3000) * MIN), 60 * MIN);
  assert.equal(tail.beyond, true, 'only the long tail is left: no finish time from it');
  assert.equal(tail.share, 0.8);
  assert.equal(fromHistory([], 0), null);
});

test('history estimates are drawn from finished spells and logged once, so they can be checked later', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Old', brief: 'b', start: false });
  const now = Date.now();
  // Each stayed Working three hours but had only 40 minutes of work (turns and helpers) in it: the
  // history counts the work, not the hours parked between scheduled checks.
  const add = db.prepare("INSERT INTO spells (task_id, kind, started_at, ended_at, end_status, active_ms) VALUES (1, 'new', ?, ?, 'review', ?)");
  for (let i = 0; i < 20; i++) add.run(now - 86400_000 - i * 1000, now - 86400_000 - i * 1000 + 180 * MIN, 40 * MIN);
  await tasks.create({ brand: 'SC', title: 'Fresh', brief: 'b', start: false });
  const est = createEstimates(db);
  const task = getTask(db, 'SC-2');
  assert.equal(est.view(task), null, 'nothing going on it: no finish to show');
  db.prepare("INSERT INTO task_runs (run_id, task_id, kind, status, created_at) VALUES ('r2', ?, 'start', 'running', ?)").run(task.id, Date.now());
  const v = est.view(task);
  assert.equal(v.source, 'history');
  assert.ok(Math.abs(v.end - (v.start + 40 * MIN)) < 2000);
  assert.ok(Date.now() - v.start < 5000, 'the clock starts at the work done so far, not when the task started Working');
  est.view(task);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM estimates WHERE source = 'history'").get().n, 1);
});

test('history leaves out spells rebuilt from before the log once there are enough logged ones', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Old', brief: 'b', start: false });
  const now = Date.now();
  // 60 rebuilt spells of 90 minutes' work and 50 logged ones of 20: the rebuilt ones ran long
  // (the 14-21 Dec 2026 history estimates ran about 1.7 times too long while they were the bulk).
  const add = db.prepare("INSERT INTO spells (task_id, kind, started_at, ended_at, end_status, active_ms, backfill) VALUES (1, 'new', ?, ?, 'review', ?, ?)");
  for (let i = 0; i < 60; i++) add.run(now - 3 * 86400_000 - i * 1000, now - 3 * 86400_000 - i * 1000 + 90 * MIN, 90 * MIN, 1);
  for (let i = 0; i < 50; i++) add.run(now - 86400_000 - i * 1000, now - 86400_000 - i * 1000 + 20 * MIN, 20 * MIN, 0);
  await tasks.create({ brand: 'SC', title: 'Fresh', brief: 'b', start: false });
  const est = createEstimates(db);
  const task = getTask(db, 'SC-2');
  db.prepare("INSERT INTO task_runs (run_id, task_id, kind, status, created_at) VALUES ('r2', ?, 'start', 'running', ?)").run(task.id, Date.now());
  const v = est.view(task);
  assert.equal(v.source, 'history');
  assert.ok(Math.abs(v.end - (v.start + 20 * MIN)) < 2000, 'drawn from the logged spells only');
  assert.equal(v.n, 50);
  // Too few logged ones: every spell counts, rebuilt ones included.
  db.prepare('DELETE FROM spells WHERE backfill = 0 AND id IN (SELECT id FROM spells WHERE backfill = 0 AND ended_at IS NOT NULL LIMIT 20)').run();
  const est2 = createEstimates(db);
  const v2 = est2.view(task, { log: false });
  assert.equal(v2.n, 90);
});

test('the report judges each corrected agent estimate by the correction it was shown with', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Now', brief: 'b', start: false });
  const now = Date.now();
  const addSpell = db.prepare("INSERT INTO spells (task_id, kind, started_at, ended_at, end_status) VALUES (1, 'reply', ?, ?, 'review')");
  const addEst = db.prepare("INSERT INTO estimates (spell_id, source, made_at, end_at) VALUES (?, 'agent', ?, ?)");
  const spell = (start, said, took) => addEst.run(addSpell.run(start, start + took * MIN).lastInsertRowid, start, start + said * MIN);
  // Twelve that ran at 0.3 of what was said, all finished before the one measured.
  for (let i = 0; i < 12; i++) spell(now - 3 * 86400_000 - i * 3600_000, 30, 9);
  const made = now - 2 * 86400_000;
  spell(made, 30, 30);
  // Twelve newer that ran as said: today's correction is 1, but the one measured was shown at 0.3.
  for (let i = 0; i < 12; i++) spell(now - 86400_000 + i * 60_000, 30, 30);
  const est = createEstimates(db);
  assert.equal(est.bias().factor, 1);
  const p = est.report({ days: 7 }).recent.find((r) => r.made_at === made);
  assert.ok(Math.abs(p.shown_minutes - 9) < 0.01, `shown ${p.shown_minutes}, want 9 (30 x 0.3)`);
});

test('a turn the owner starts on a Working task that had gone quiet starts a new spell; one during work does not', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Quiet', brief: 'b', start: false });
  const est = createEstimates(db);
  const task = getTask(db, 'SC-1');
  const first = spells(db, 'SC-1')[0];
  est.restartIfIdle(task, 'message', { busy: false });
  assert.equal(spells(db, 'SC-1').length, 1, 'no turn has ended in this spell yet: the same stretch');
  db.prepare("INSERT INTO task_runs (run_id, task_id, kind, status, created_at, ended_at) VALUES ('r1', ?, 'start', 'completed', ?, ?)").run(task.id, first.started_at + 1, first.started_at + 2);
  est.restartIfIdle(task, 'message', { busy: true });
  assert.equal(spells(db, 'SC-1').length, 1, 'work still going: joins the spell');
  est.restartIfIdle(task, 'results', { busy: false });
  assert.equal(spells(db, 'SC-1').length, 1, 'not an owner turn');
  est.restartIfIdle(task, 'message', { busy: false });
  const s = spells(db, 'SC-1');
  assert.equal(s.length, 2);
  assert.equal(s[0].end_status, 'restarted');
  assert.equal(s[1].kind, 'reply');
});

test('the words: the row leads with the time left then the percent, over the estimate, and past all similar work', () => {
  const start = Date.parse('2026-12-14T13:00:00Z');
  const end = start + 60 * MIN;
  const mid = progressOf({ start, end }, start + 15 * MIN);
  assert.equal(mid.pct, 25);
  assert.equal(mid.short, '45 min left · 25%');
  assert.equal(mid.time, '45 min left');
  assert.equal(progressOf({ start, end }, end - 20_000).short, 'Under a minute left · 99%');
  assert.equal(progressOf({ start, end: start + 30 * 60 * MIN }, start).short, '1 d 6 h left · 0%');
  assert.match(mid.long, /^About 45 min left · finish around \d\d:\d\d$/);
  const over = progressOf({ start, end }, end + 12 * MIN);
  assert.equal(over.pct, null, 'no percentage from a time that has passed');
  assert.ok(over.over > 0);
  assert.equal(over.short, '12 min over');
  assert.equal(progressOf({ start, end, stepsPct: 70 }, end + 12 * MIN).short, '12 min over · 70%');
  const steps = progressOf({ start, end, stepsPct: 70 }, start + 10 * MIN);
  assert.equal(steps.pct, 70);
  const beyond = progressOf({ start, beyond: true, share: 0.96 }, start + 200 * MIN);
  assert.equal(beyond.pct, null);
  assert.equal(beyond.long, 'Running 3 h 20 min · no finish time from past work');
  assert.equal(beyond.short, 'Running 3 h 20 min');
  assert.equal(progressOf({ start, beyond: true, stepsPct: 40 }, start + 65 * MIN).short, 'Running 1 h 5 min · 40%');
});

test('a Working row carries the ring and finish time; rows not Working carry none', (t) => {
  // Midday: a finish time past midnight is shown with its date, so near midnight the row reads differently.
  t.mock.timers.enable({ apis: ['Date'], now: new Date().setUTCHours(12, 0, 0, 0) });
  const start = Date.now() - 10 * MIN;
  setEstimateOf((t) => (t.status === 'working' ? { start, end: start + 40 * MIN, source: 'agent', factor: 1, measured: 0 } : null));
  try {
    const row = taskRow({ ref: 'ABC-12', title: 'Make the thing', status: 'working', updated_at: Date.now(), tags: [] }, { now: 'Building it' });
    assert.match(row, /class="row-prog" data-prog data-start="\d+" data-end="\d+"/);
    assert.match(row, /<span class="rp-t">30 min left<\/span><span class="rp-p"><span class="rp-d" aria-hidden="true">·<\/span><svg class="pring[^"]*"[^>]*>.*?<\/svg><span>25%<\/span><\/span>/, 'the time left first, then the ring beside the percent it draws');
    assert.ok(row.indexOf('rp-t') < row.indexOf('class="pring'), 'the ring never sits before the time left');
    assert.match(row, /title="Estimated finish \d\d:\d\d\. /, 'the clock time is kept on hover');
    assert.match(row, /<span class="row-meta"><span class="row-prog"/, 'the time leads the meta line, the same place on every row');
    const done = taskRow({ ref: 'ABC-13', title: 'Made', status: 'review', updated_at: Date.now(), tags: [] });
    assert.doesNotMatch(done, /row-prog/);
  } finally {
    setEstimateOf(() => null);
  }
});

async function serve(t) {
  const ctx = setup();
  const workers = createWorkers({ db: ctx.db, adapter: ctx.adapter, log: quiet });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, workers, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, base: `http://127.0.0.1:${server.address().port}` };
}
const callTool = async (base, name, args) => {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const r = (await res.json()).result;
  return { isError: !!r.isError, data: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) };
};

test('task_update: an estimate-only update changes nothing else and comes back with the progress; a bad one is refused whole', async (t) => {
  const { db, tasks, base, sent } = await serve(t);
  await tasks.create({ brand: 'SC', title: 'Estimate me', brief: 'b', start: false });
  const before = getTask(db, 'SC-1');
  const r = await callTool(base, 'task_update', { ref: 'SC-1', estimate_minutes: 45, steps_done: 1, steps_total: 4 });
  assert.equal(r.isError, false, r.data);
  assert.equal(r.data.status, 'working');
  assert.equal(r.data.progress.percent, 25);
  assert.equal(r.data.progress.from, 'your estimate');
  assert.ok(r.data.progress.expected_finish);
  assert.equal(getTask(db, 'SC-1').summary, before.summary);
  assert.equal(sent.length, 0, 'no alert');
  const bad = await callTool(base, 'task_update', { ref: 'SC-1', summary: 'changed', estimate_minutes: 0 });
  assert.equal(bad.isError, true);
  assert.match(bad.data, /Nothing in this update was applied: estimate_minutes/);
  assert.notEqual(getTask(db, 'SC-1').summary, 'changed', 'nothing applied');
  const both = await callTool(base, 'task_update', { ref: 'SC-1', summary: 'Halfway', estimate_minutes: 20 });
  assert.equal(both.data.summary, 'Halfway');
  assert.ok(both.data.progress);
  const rep = await callTool(base, 'estimates_report', { days: 7 });
  assert.equal(rep.isError, false);
  assert.equal(rep.data.days, 7);
  assert.ok(Array.isArray(rep.data.benchmarks));
});

test('the run rules ask for an estimate and the Estimates page draws', async (t) => {
  const { tasks, base, db } = await serve(t);
  await tasks.create({ brand: 'SC', title: 'Rules', brief: 'b', start: false });
  const { runInstructions } = await import('../src/tasks.js');
  const text = runInstructions(getTask(db, 'SC-1'), 'https://app.test');
  assert.match(text, /estimate_minutes with task_update/);
  const res = await fetch(`${base}/admin/estimates?days=7`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /How long work usually takes/);
  assert.match(html, /Took vs estimate/);
});

test('the Working tab lists tasks soonest finish first, then those with no finish time, then the rest', () => {
  const now = Date.now();
  const at = (m) => ({ start: now - 10 * MIN, end: now + m * MIN, source: 'agent', factor: 1, measured: 0 });
  const plan = { A: at(90), B: null, C: at(5), D: { start: now - 300 * MIN, beyond: true, share: 0.9, source: 'history', n: 50 }, E: at(-3), F: at(40) };
  const tasks = Object.keys(plan).map((k, i) => ({ id: i + 1, ref: `ABC-${i + 1}`, title: `Task ${k}`, status: 'working', updated_at: now - i * 1000, tags: [], k }));
  assert.deepEqual(byFinish(tasks, (t) => plan[t.k]).map((t) => t.k), ['E', 'C', 'F', 'A', 'D', 'B']);
  setEstimateOf((t) => plan[t.k]);
  try {
    const html = inboxHtml({ groups: { working: tasks }, counts: { working: tasks.length }, tab: 'working', optionsOf: () => [], nowOf: () => null });
    const order = [...html.matchAll(/Task ([A-F])</g)].map((m) => m[1]);
    assert.deepEqual(order, ['E', 'C', 'F', 'A', 'D', 'B']);
  } finally {
    setEstimateOf(() => null);
  }
});

test('past work it cannot be timed from: one figure on the page, the right plural, counts while there are few, never 100%', () => {
  const start = Date.parse('2026-12-14T15:10:00Z');
  const now = start + 2 * MIN;
  // The screen that was reported: one similar task, shorter than this has run, no estimate from the agent.
  const h = fromHistory([1.5 * MIN], now - start);
  const e = { start, steps: null, stepsPct: null, ...h, source: 'history', basis: 'similar', on: '' };
  const why = progressWhy(e);
  assert.match(why, /^Longer than the one similar task took\. No estimate from .+ yet\.$/);
  const box = progressBox(e, why, now);
  assert.match(box, /Running 2 min · no finish time from past work/);
  assert.equal((box.replace(/<[^>]*>/g, ' ').match(/\d+%/g) || []).length, 0, 'no percentage drawn from a single task');
  assert.doesNotMatch(box, /\b1 similar tasks\b/);
  // How it compares is said once: the top line carries no figure of its own.
  assert.equal(progressOf({ start, beyond: true }, now).long, 'Running 2 min · no finish time from past work');

  const w = (n, share, more = {}) => progressWhy({ beyond: true, n, share, source: 'history', basis: 'similar', on: '', ...more });
  assert.match(w(4, 1), /^Longer than all 4 similar tasks took\./);
  assert.match(w(1, 0), /^Only 1 similar task so far, too few to estimate from\./);
  assert.match(w(3, 0), /^Only 3 similar tasks so far, too few to estimate from\./);
  assert.match(w(5, 0.4), /^Only 3 of the 5 similar tasks ran this long, too few to estimate from\./);
  assert.match(w(8, 0.75), /^Longer than 6 of the 8 similar tasks took\./);
  assert.match(w(1, 1, { on: 'SEO' }), /^Longer than the one similar SEO task took\./);
  assert.match(w(9, 1, { on: 'SEO, App build' }), /^Longer than all 9 similar SEO and App build tasks took\./);
  // Plenty of them: a share, which stays under 100% while any took longer, and is "all" when none did.
  assert.match(w(400, 1 - 1 / 400), /^Longer than 99% of 400 similar tasks took\./);
  assert.match(w(400, 1), /^Longer than all 400 similar tasks took\./);
  assert.match(w(40, 0.9, { basis: 'routine' }), /^Longer than 90% of this routine's last 40 runs took\./);
  assert.match(w(12, 1, { basis: 'routine' }), /^Longer than all of this routine's last 12 runs took\./);
  for (const [n, share] of [[1, 1], [2, 1], [7, 0.95], [25, 0.98], [3000, 0.9999]]) assert.doesNotMatch(w(n, share), /100%/);
  // Not past it: the line it rests on keeps the right plural too.
  assert.match(progressWhy({ n: 6, source: 'history', basis: 'similar', on: '' }), /^From 6 similar tasks\./);
});

// A Working task with work going and no estimate from its agent gets one asked for: when a turn ends
// with helpers still running, and by the sweep for tasks already sitting like that (for instance ones
// that started before estimates existed). Once per stretch of Working, with past figures attached.

const helperOn = (db, ref, n = 1) => db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, created_at) VALUES (?, ?, 'hermes_subagent', ?, 'h', 'running', ?, ?)")
  .run(getTask(db, ref).id, n, `20261214_1500_${ref}_${n}`, Date.now(), Date.now());

test('a turn that ends Working with a helper still going and no estimate asks the agent once for one', async (t) => {
  const { adapter, tasks, db } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Long build', brief: 'b' });
  helperOn(db, 'SC-1');
  adapter.status.run_1 = { status: 'completed' };
  await until(() => adapter.runs.length === 2);
  const ask = adapter.runs[1];
  assert.match(ask.input, /^\[TechTeamUp\] SC-1 is still Working with work going, but you have not said how long/);
  assert.match(ask.input, /give estimate_minutes with task_update now/);
  assert.match(ask.input, /This stretch has run/);
  assert.match(ask.input, /above 0 and at most 10080 \(one week\).*never send 0.*that is Waiting/);
  assert.equal(db.prepare("SELECT kind FROM task_runs WHERE run_id = 'run_2'").get().kind, 'estimate');
  // The asking turn ends without an estimate: it is not asked again in this stretch.
  adapter.status.run_2 = { status: 'completed' };
  await until(() => db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_2'").get().status === 'completed');
  await tick(80);
  assert.equal(adapter.runs.length, 2);
  assert.deepEqual(await tasks.estimateSweep(), []);
});

test('an agent that has given an estimate is not asked, and a task with nothing going gets the status nudge instead', async (t) => {
  const { adapter, tasks, db } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Estimated', brief: 'b' });
  tasks.estimates.record(getTask(db, 'SC-1'), { minutes: 20 });
  helperOn(db, 'SC-1');
  adapter.status.run_1 = { status: 'completed' };
  await until(() => db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_1'").get().status === 'completed');
  await tick(80);
  assert.equal(adapter.runs.length, 1);
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Idle', brief: 'b' });
  const last = adapter.runs.at(-1).id;
  adapter.status[last] = { status: 'completed' };
  await until(() => adapter.runs.length === 3);
  assert.match(adapter.runs[2].input, /still marked Working and nothing running/);
});

test('the sweep asks Working tasks with work going and no estimate, and skips the rest', async (t) => {
  const { adapter, tasks, db } = setup();
  t.after(() => tasks.stop());
  for (const title of ['Going, no estimate', 'Going, estimated', 'Nothing going', 'Paused']) await tasks.create({ brand: 'SC', project: 'Content', title, brief: 'b', start: false });
  for (const ref of ['SC-1', 'SC-2', 'SC-4']) helperOn(db, ref);
  tasks.estimates.record(getTask(db, 'SC-2'), { minutes: 30 });
  db.prepare("UPDATE tasks SET paused_at = ? WHERE ref = 'SC-4'").run(Date.now());
  // Helpers' helpers need a session to run turns in.
  for (const ref of ['SC-1', 'SC-2', 'SC-3', 'SC-4']) db.prepare("UPDATE tasks SET session_id = ? WHERE ref = ?").run(`api_${ref}`, ref);
  assert.deepEqual(await tasks.estimateSweep(), ['SC-1']);
  await until(() => adapter.runs.some((r) => /SC-1 is still Working with work going/.test(r.input)));
  // Asked once: the next sweep leaves it alone.
  assert.deepEqual(await tasks.estimateSweep(), []);
});

test('the asking turn shows on the timeline as one plain line', () => {
  assert.equal(appNudge('[TechTeamUp] SC-1 is still Working with work going, but you have not said how long it will be, so the owner can\'t see when it will be back.'), 'Asked Assistant how long it will take');
});

// A routine run with too few runs of its own (a new or weekly routine) is compared with the runs of
// every routine, so it still shows a finish time; only with too few of those too is there none.
test('a routine with too few runs of its own is estimated from the runs of every routine', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  const sec = (ms) => ms / 1000;
  const nowMs = Date.now();
  const addType = (job) => db.prepare('INSERT INTO task_types (name, cron_job_id) VALUES (?, ?)').run(`Routine ${job}`, job).lastInsertRowid;
  const addRun = (job, i, minutes, ago) => db.prepare('INSERT INTO cron_runs (session_id, cron_job_id, started_at, ended_at) VALUES (?, ?, ?, ?)').run(`cron_${job}_${i}`, job, sec(nowMs - ago), sec(nowMs - ago + minutes * MIN));
  const newType = addType('weekly1');
  addRun('weekly1', 1, 20, 7 * 86400_000);
  addRun('weekly1', 2, 30, 14 * 86400_000);
  await tasks.create({ brand: 'SC', title: 'Weekly check run', brief: 'b', start: false });
  const task = getTask(db, 'SC-1');
  db.prepare("UPDATE spells SET kind = 'routine', type_id = ?, started_at = ? WHERE task_id = ?").run(newType, nowMs - 10 * MIN, task.id);
  const est = createEstimates(db, { now: () => nowMs });
  // Only two routine runs anywhere: too few to go on.
  let v = est.view({ ...task, task_type_id: newType }, { nowMs, log: false });
  assert.equal(v.basis, 'new-routine');
  assert.match(progressWhy(v), /^Too few past runs of this routine to estimate\./);
  // Plenty of other routines' runs: a finish time from them, said so under the bar.
  for (let i = 0; i < 30; i++) addRun('busy', i, 15 + i, (i + 1) * 3600_000);
  est.clearCache();
  v = est.view({ ...task, task_type_id: newType }, { nowMs, log: false });
  assert.equal(v.basis, 'routines');
  assert.equal(v.own, 2);
  assert.ok(!v.beyond && v.end > nowMs, 'a finish time ahead');
  assert.match(progressWhy(v), /^From \d+ runs of all routines, as this routine has run only 2 times\./);
  assert.match(progressOf(v, nowMs).long, /left · finish around/);
  // A routine that has never run says so.
  assert.match(progressWhy({ ...v, own: 0 }), /as this routine has not run before\./);
  assert.match(progressWhy({ ...v, own: 1 }), /has run only once\./);
});

// A due run can wait in line for a slot for an hour or more: that wait is not how long its work takes.
test("a routine's estimate counts its latest woken runs from when their work began", async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  const nowMs = Date.now();
  const type = db.prepare("INSERT INTO task_types (name, cron_job_id) VALUES ('Hourly', 'hourly1')").run().lastInsertRowid;
  const add = db.prepare('INSERT INTO cron_runs (session_id, cron_job_id, started_at, began_at, ended_at, message_count) VALUES (?, ?, ?, ?, ?, ?)');
  const row = (i, { hours, wait = 0, minutes, msgs = 5 }) => {
    const s = (nowMs - hours * 3600_000) / 1000;
    add.run(`h${i}`, 'hourly1', s, msgs ? s + wait * 60 : null, s + (wait + minutes) * 60, msgs);
  };
  for (let i = 0; i < 30; i++) row(i, { hours: 100 + i, minutes: 60 }); // how long it took weeks ago
  for (let i = 30; i < 40; i++) row(i, { hours: 10 + i, wait: 90, minutes: 10 + (i % 3) });
  for (let i = 40; i < 60; i++) row(i, { hours: (i - 39) / 10, minutes: 0, msgs: 0 }); // quick checks that woke nobody
  await tasks.create({ brand: 'SC', title: 'Hourly run', brief: 'b', start: false });
  const task = getTask(db, 'SC-1');
  add.run('now', 'hourly1', nowMs / 1000 - 7200, nowMs / 1000 - 120, null, 3); // due 2 hours ago, at work for 2 minutes
  db.prepare("UPDATE spells SET kind = 'routine', type_id = ? WHERE task_id = ?").run(type, task.id);
  const v = createEstimates(db, { now: () => nowMs }).view({ ...task, task_type_id: type, run_session: 'now' }, { nowMs, log: false });
  assert.equal(v.basis, 'routine');
  assert.ok(Math.abs(v.start - (nowMs - 120_000)) < 1000, 'its clock starts when its work began');
  assert.ok(Math.abs(v.end - v.start - 11 * MIN) < 1000, `about 11 minutes of work, got ${(v.end - v.start) / MIN}`);
});

test('history rests on the newest spells, and never on ones with no work in them', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Past', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'Now', brief: 'b', start: false });
  const nowMs = Date.now();
  const add = db.prepare("INSERT INTO spells (task_id, kind, started_at, ended_at, end_status, active_ms) VALUES (1, 'new', ?, ?, 'review', ?)");
  const spell = (ago, minutes) => add.run(nowMs - ago - 90 * MIN, nowMs - ago, minutes * MIN);
  for (let i = 0; i < 300; i++) spell((30 + i / 100) * 86400_000, 5);
  for (let i = 0; i < 200; i++) spell((1 + i / 100) * 86400_000, 40);
  for (let i = 0; i < 250; i++) spell(i * MIN, 0);
  const est = createEstimates(db, { now: () => nowMs });
  const task = getTask(db, 'SC-2');
  db.prepare("INSERT INTO task_runs (run_id, task_id, kind, status, created_at) VALUES ('r1', ?, 'start', 'running', ?)").run(task.id, nowMs - 1000);
  const v = est.view(task, { nowMs, log: false });
  assert.equal(v.source, 'history');
  assert.ok(Math.abs(v.end - v.start - 40 * MIN) < 1000, `40 minutes like the recent ones, got ${(v.end - v.start) / MIN}`);
});

// The findings of the task-duration study fed back into the estimates.
test('work time: turns and helpers in a stretch, overlaps once, filled in for ended spells', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Parked', brief: 'b', start: false });
  const s0 = Date.now() - 5 * 3600_000;
  const id = db.prepare("INSERT INTO spells (task_id, kind, started_at, ended_at, end_status) VALUES (1, 'new', ?, ?, 'review')").run(s0, s0 + 4 * 3600_000).lastInsertRowid;
  const run = db.prepare("INSERT INTO task_runs (run_id, task_id, kind, status, created_at, ended_at) VALUES (?, 1, 'start', 'completed', ?, ?)");
  run.run('a', s0 - 5 * MIN, s0 + 10 * MIN); // started before the spell: only its part inside counts
  run.run('b', s0 + 3 * 3600_000, s0 + 3 * 3600_000 + 20 * MIN);
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, ended_at, created_at) VALUES (1, 1, 'hermes_subagent', 'h1', 'helper', 'finished', ?, ?, ?)").run(s0 + 3 * 3600_000 + 10 * MIN, s0 + 3 * 3600_000 + 30 * MIN, s0);
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, ended_at, created_at) VALUES (1, 2, 'cron_job', 'c1', 'check', 'finished', ?, ?, ?)").run(s0, s0 + 4 * 3600_000, s0);
  const est = createEstimates(db);
  assert.equal(est.activeMs(1, s0, s0 + 4 * 3600_000), 40 * MIN, '10 + 30 minutes; the scheduled check does not count');
  est.fillActive();
  assert.equal(db.prepare('SELECT active_ms FROM spells WHERE id = ?').get(id).active_ms, 40 * MIN);
});

test('the correction reaches down to 0.2, follows the most recent estimates, and the agent is told how they ran', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Now', brief: 'b', start: false });
  const now = Date.now();
  const addSpell = db.prepare("INSERT INTO spells (task_id, kind, started_at, ended_at, end_status) VALUES (1, 'reply', ?, ?, 'review')");
  const addEst = db.prepare("INSERT INTO estimates (spell_id, source, made_at, end_at) VALUES (?, 'agent', ?, ?)");
  const past = (i, said, took) => {
    const start = now - (i + 2) * 3600_000;
    addEst.run(addSpell.run(start, start + took * MIN).lastInsertRowid, start, start + said * MIN);
  };
  // The newest 30: said 30 minutes, took 9 (0.3). Older ones (took as long as said) are left out.
  for (let i = 0; i < 30; i++) past(i, 30, 9);
  for (let i = 30; i < 60; i++) past(i, 30, 30);
  const est = createEstimates(db);
  const task = getTask(db, 'SC-1');
  est.record(task, { minutes: 60 });
  const v = est.view(task);
  assert.equal(Math.round(v.factor * 100) / 100, 0.3, 'not held at 0.5');
  assert.ok(Math.abs(v.end - (Date.now() + 18 * MIN)) < 5000, '60 minutes shown as 18');
  assert.match(est.biasHint(), /^Your last 30 checked estimates ran about 3 times too long: the work took about 30% of the time you gave/);
  const { runInstructions } = await import('../src/tasks.js');
  assert.match(runInstructions(task, 'https://app.test'), /estimate realistically, not hopefully\./);
  assert.doesNotMatch(runInstructions(task, 'https://app.test'), /Your last \d/, 'it goes with the turn, not in the rules (steady-rules.test.js)');
  const r = est.report({ days: 30 });
  assert.equal(r.correction.low, 0.2);
  assert.equal(r.correction.raw, 0.3);
  // Long tasks still going that have already run past the median count as above it: here enough of
  // them to move the median off 0.3.
  for (let i = 0; i < 32; i++) {
    await tasks.create({ brand: 'SC', title: `Long ${i}`, brief: 'b', start: false });
    const sp = db.prepare('SELECT s.id FROM spells s JOIN tasks t ON t.id = s.task_id WHERE t.title = ? AND s.ended_at IS NULL').get(`Long ${i}`);
    addEst.run(sp.id, now - 60 * MIN, now - 30 * MIN); // said 30 minutes, has run 60
  }
  const est2 = createEstimates(db);
  assert.ok(est2.bias().factor > 1, 'overrunning work still going pulls the correction up');
});

test('steps are logged as a step-rate estimate to be measured, not shown; history shows its usual range', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Steps', brief: 'b', start: false });
  const est = createEstimates(db);
  const task = getTask(db, 'SC-1');
  db.prepare('UPDATE spells SET started_at = ? WHERE task_id = ?').run(Date.now() - 10 * MIN, task.id);
  est.record(task, { minutes: 60, steps_done: 2, steps_total: 5 });
  const row = db.prepare("SELECT * FROM estimates WHERE source = 'steps'").get();
  assert.ok(row, 'logged');
  assert.ok(Math.abs(row.end_at - row.made_at - 15 * MIN) < 5000, '10 minutes for 2 steps: 15 for the 3 left');
  assert.equal(est.view(task).source, 'agent', 'the agent figure is still the one shown');
  est.record(task, { minutes: 30 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM estimates WHERE source = 'steps'").get().n, 1, 'only when steps are given');
  const start = 1_000_000;
  assert.equal(progressWhy({ source: 'history', basis: 'similar', start, end: start + 30 * MIN, low: start + 15 * MIN, high: start + 40 * MIN, n: 40, on: '' }), 'From 40 similar tasks, usually 15 min to 40 min of work. No estimate from Assistant yet.');
  assert.equal(progressWhy({ source: 'history', basis: 'routine', start, end: start + 5 * MIN, low: start + 3 * MIN, high: start + 8 * MIN, n: 12 }), "From this routine's last 12 runs, usually 3 min to 8 min.");
});
