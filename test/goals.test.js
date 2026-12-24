// A workspace's strategy is laid out top down (values, vision, strategy, goals for 3 years,
// this year and this quarter, scorecard), every task and routine is linked to the goal it serves,
// and runs, the workspace page and the dashboard all read it from that one home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { runInstructions } from '../src/tasks.js';
import { strategiesFor } from '../src/strategy.js';
import { progressOf, unlinkedWork } from '../src/goals.js';
import { quiet, setup } from './helpers.js';

async function serve(t) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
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
const page = async (base, path) => (await fetch(`${base}${path}`)).text();

test('goals top down, scorecard, strategy parts; work linked to goals; shown and given to runs', async (t) => {
  const { base, db, tasks } = await serve(t);
  // Parts: each given part replaces that part, the rest stay (old notes kept).
  await callTool(base, 'strategy_set', { brand: 'HC', text: '- Old note kept.' });
  let r = await callTool(base, 'strategy_set', { brand: 'HC', vision: 'The name local cafes trust for coffee.', values: '- Wholesale only, never sell retail.', strategy: '- Win through SEO and AI answers.', owner_words: 'Use this structure', via: 'task SYS-1' });
  assert.equal(r.isError, false);
  assert.equal(r.data.strategy.text, '- Old note kept.');
  r = await callTool(base, 'strategy_set', { brand: 'HC', vision: 'Trusted name.' });
  assert.equal(r.data.strategy.values, '- Wholesale only, never sell retail.');
  assert.equal(r.data.strategy.vision, 'Trusted name.');
  assert.equal((await callTool(base, 'strategy_set', { brand: 'HC' })).isError, true); // nothing given
  // Working rules: their own part, word for word under the process step each governs.
  r = await callTool(base, 'strategy_set', { brand: 'HC', rules: 'SEO > Link building\n- Free links only until January.' });
  assert.equal(r.data.strategy.rules, 'SEO > Link building\n- Free links only until January.');
  assert.equal(r.data.strategy.vision, 'Trusted name.');

  // Goals: 3y > 1y > quarter, each part of the longer one; figures and progress.
  const g3 = (await callTool(base, 'goal_set', { brand: 'HC', horizon: '3y', title: '£1m a year revenue', unit: '£', target: 1000000, due_on: '2029-12-31' })).data.goal;
  const g1 = (await callTool(base, 'goal_set', { brand: 'HC', horizon: '1y', title: '£400k revenue in 2027', unit: '£', target: 400000, part_of: g3.id, due_on: '2027-12-31' })).data.goal;
  const gq = (await callTool(base, 'goal_set', { brand: 'HC', horizon: 'quarter', title: '30 shop orders a month', unit: 'orders', baseline: 10, target: 30, current: 20, part_of: g1.id, due_on: '2027-03-31' })).data.goal;
  assert.equal(gq.progress, 0.5);
  assert.match((await callTool(base, 'goal_set', { brand: 'HC', horizon: '3y', title: 'x', part_of: gq.id })).data, /part of a longer one/);
  assert.match((await callTool(base, 'goal_set', { brand: 'HC', horizon: 'quarter', title: 'x', due_on: '31/03/2027' })).data, /2027-03-31/);
  assert.match((await callTool(base, 'goal_set', { brand: 'HC', horizon: 'quarter', title: 'x', target: 'lots' })).data, /number/);
  // A change by id touches only what is given.
  assert.equal((await callTool(base, 'goal_set', { brand: 'HC', id: gq.id, current: 26 })).data.goal.title, '30 shop orders a month');
  const sc = (await callTool(base, 'scorecard_set', { brand: 'HC', name: 'Shop orders this week', unit: 'orders', target: 7, current: 5, source: 'Woo', goal: gq.id })).data.number;
  assert.equal(sc.current, 5);
  assert.match(sc.as_of, /^\d{4}-\d{2}-\d{2}$/);

  // Work is linked: on create (checked before anything is saved), by update (no alert), on routines.
  const bad = await callTool(base, 'task_create', { brand: 'HC', title: 'Should not exist', brief: 'b', start: false, goal: 99999 });
  assert.equal(bad.isError, true);
  assert.match(bad.data, /not an active goal.*30 shop orders a month/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE title = 'Should not exist'").get().n, 0);
  const c = await callTool(base, 'task_create', { brand: 'HC', title: 'Shop email', brief: 'b', start: false, goal: gq.id });
  assert.equal(c.data.goal, '30 shop orders a month');
  const c2 = await callTool(base, 'task_create', { brand: 'HC', title: 'Fix the footer', brief: 'b', start: false });
  assert.match(c2.data.goal_missing, /task_update/);
  assert.deepEqual(unlinkedWork(db, getTask(db, c2.data.ref).brand_id).tasks.map((x) => x.ref), [c2.data.ref]);
  const before = getTask(db, c2.data.ref);
  const u = await callTool(base, 'task_update', { ref: c2.data.ref, goal: 'upkeep' });
  assert.equal(u.data.goal, 'Keeping things running');
  assert.deepEqual([getTask(db, c2.data.ref).status, getTask(db, c2.data.ref).summary], [before.status, before.summary]); // a goal-only update changes nothing else
  // A goal by title, and a goal of another workspace refused.
  const scg = (await callTool(base, 'goal_set', { brand: 'SC', horizon: 'quarter', title: 'SC goal' })).data.goal;
  assert.match((await callTool(base, 'task_update', { ref: c.data.ref, goal: scg.id })).data, /not an active goal/);
  assert.equal((await callTool(base, 'task_update', { ref: c.data.ref, goal: '30 shop orders a month' })).data.goal, '30 shop orders a month');
  // Group goals serve every workspace.
  const gg = (await callTool(base, 'goal_set', { brand: 'group', horizon: '1y', title: 'Cash preserved' })).data.goal;
  assert.equal((await callTool(base, 'task_update', { ref: c2.data.ref, goal: gg.id })).data.goal, 'Cash preserved');
  const typeId = db.prepare("INSERT INTO task_types (name, cron_job_id, enabled) VALUES ('Shop sweep', 'job-shop', 1)").run().lastInsertRowid;
  const rt = await callTool(base, 'task_type_set', { cron_job_id: 'job-shop', brand: 'HC', goal: gq.id });
  assert.equal(rt.data.goal, '30 shop orders a month');
  assert.equal(db.prepare('SELECT goal_id FROM task_types WHERE id = ?').get(typeId).goal_id, gq.id);

  // strategy_get carries the parts, goals with their linked work and the scorecard.
  const got = (await callTool(base, 'strategy_get', { brand: 'HC', history: true })).data;
  const q = got.strategy.goals.find((g) => g.id === gq.id);
  assert.deepEqual([q.open_tasks, q.routines, q.part_of], [1, 1, g1.id]);
  assert.equal(got.strategy.scorecard[0].name, 'Shop orders this week');
  assert.equal(got.history[0].vision, 'Trusted name.');

  // Runs get it, with their own goal or the ask to link one.
  const task = getTask(db, c.data.ref);
  const ins = runInstructions(task, 'http://x', { strategies: strategiesFor(db, task), goal: '30 shop orders a month' });
  assert.match(ins, /Vision: Trusted name\./);
  assert.match(ins, new RegExp(`- ${gq.id}: 30 shop orders a month \\(target 30 orders by 2027-03-31; now 26 orders\\)`));
  assert.match(ins, /Standing notes \(not yet sorted/);
  assert.match(ins, /Working rules \(word for word, under the process step each governs.*\nSEO > Link building\n- Free links only until January\./s);
  assert.match(ins, /Every task and routine serves one goal/);
  assert.match(ins, /This task serves: 30 shop orders a month\./);
  const fresh = await tasks.create({ brand: 'HC', title: 'Loose', brief: 'b', start: false });
  assert.match(runInstructions(getTask(db, fresh.ref), 'http://x', { strategies: strategiesFor(db, getTask(db, fresh.ref)) }), /not linked to a goal yet: link it with task_update\(ref "HC-\d+", goal/);

  // The workspace page shows the plan; the dashboard card shows this quarter's goals.
  const slug = db.prepare("SELECT tg.slug FROM brands b JOIN tags tg ON tg.brand_id = b.id WHERE b.key = 'HC'").get().slug;
  const wp = await page(base, `/w/${slug}`);
  assert.match(wp, /class="plan-vision"><span class="strat-k">.*Vision<\/span>Trusted name\./s);
  assert.match(wp, /<span class="goal-t">30 shop orders a month<\/span><span class="goal-pct">80%<\/span>/);
  assert.match(wp, /26 of 30 orders \(from 10\)/);
  // A percent goal reads as one, and the starting figure shows only once the figure has moved.
  const pg = (await callTool(base, 'goal_set', { brand: 'HC', horizon: 'quarter', title: 'Win a quarter of quotes', unit: 'percent', baseline: 16.7, current: 16.7, target: 25 })).data.goal;
  const wp2 = await page(base, `/w/${slug}`);
  assert.match(wp2, /16\.7% now, target 25% <span class="g-asof">as of \d{1,2} [A-Z][a-z]+( \d{4})?<\/span><\/span>/);
  assert.doesNotMatch(wp2, /16\.7% now, target 25% \(from/);
  assert.match(wp2, /goal-pct zero">0%/);
  await callTool(base, 'goal_set', { brand: 'HC', id: pg.id, remove: true });
  assert.match(wp, /1 open task · 1 routine/);
  assert.match(wp, /Shop orders this week/);
  assert.match(wp, /Standing notes/);
  assert.match(wp, /Working rules.*Free links only until January\./s);
  assert.match(wp, /1 piece of work serves no goal yet/); // "Loose"
  const ov = await page(base, '/overview');
  assert.match(ov, /<span class="ws-card-line">Trusted name\.<\/span><span class="ws-goals"><span>1 goal this quarter · 80% of the way<\/span>/);
  // Removing a goal unlinks its work.
  await callTool(base, 'goal_set', { brand: 'HC', id: gq.id, remove: true });
  assert.equal(getTask(db, c.data.ref).goal_id, null);
});

test('progress: from the baseline to the target, kept between 0 and 1; unknown without figures', () => {
  assert.equal(progressOf({ baseline: 10, target: 30, current: 20 }), 0.5);
  assert.equal(progressOf({ baseline: null, target: 40, current: 10 }), 0.25);
  assert.equal(progressOf({ baseline: 10, target: 30, current: 50 }), 1);
  assert.equal(progressOf({ baseline: 50, target: 20, current: 35 }), 0.5); // going down
  assert.equal(progressOf({ target: 30, current: null }), null);
});

test('goal_set: a target under its start must say which it is; every other goal needs nothing', async (t) => {
  const c = await serve(t);
  const set = async (a) => (await callTool(c.base, 'goal_set', { brand: 'HC', ...a })).data;
  const cut = { horizon: 'quarter', title: 'Share under 60%', unit: '%', baseline: 65, target: 60, current: 65 };
  assert.match(await set(cut), /aim.*stay_above.*reach.*Nothing was saved/s);
  assert.equal((await set({ ...cut, aim: 'reach' })).goal.progress, 0);
  assert.equal((await set({ horizon: 'quarter', title: 'Repay the loan', baseline: 500, target: 0, current: 500 })).goal.aim, null);
  const up = (await set({ horizon: 'quarter', title: '30 orders', baseline: 10, target: 30, current: 12 })).goal;
  assert.match(await set({ id: up.id, target: 5 }), /aim/);
  assert.match(await set({ id: up.id, target: null, aim: 'stay_above' }), /target/);
  // A goal saved before aims were kept still takes a new figure.
  c.db.prepare("UPDATE goals SET baseline = 65, target = 60, aim = '' WHERE id = ?").run(up.id);
  assert.equal((await set({ id: up.id, current: 63 })).goal.current, 63);
});
