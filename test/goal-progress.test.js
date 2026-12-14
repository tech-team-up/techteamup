// Progress shown and goals hit marked, calmly: a goal at its target shows a full bar, a tick and the
// day it was first reached; goals marked met stay on the workspace page, folded; each goal figure
// says when it was set; scorecard numbers that count up get a bar (never one that should fall); the
// Overview counts the work done this week (Monday start, UK time) and lists the wins week by week.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { setup } from './helpers.js';
import { directionOf, goalHit, goalSet, metGoalsOf, sameMeasure, scoreCountsUp, scoreProgress, setupGoals } from '../src/goals.js';
import { getStrategy } from '../src/strategy.js';
import { dashboardData, weekStart, winsOf, workspaceData, findWorkspace } from '../src/dashboard.js';
import { doneSince } from '../src/db.js';
import { overview } from '../src/projects.js';
import { dashboardHtml, goalsGlance, planHtml, winsHtml } from '../src/views.js';

const brandId = (db, key = 'HC') => db.prepare('SELECT id FROM brands WHERE key = ?').get(key).id;
const at = (iso) => Date.parse(iso);

test('direction and hit: read from the goal\'s own start and target; a floor dropping through is never a hit', () => {
  assert.equal(directionOf({ baseline: 10, target: 30 }), 'up');
  assert.equal(directionOf({ baseline: null, target: 40 }), 'up');
  assert.equal(directionOf({ baseline: 38000, target: 0 }), 'down');
  assert.equal(directionOf({ baseline: null, target: 0 }), 'flat');
  assert.equal(directionOf({ target: null }), null);
  assert.equal(goalHit({ baseline: 37, target: 50, current: 109 }), true); // count-up, past the target
  assert.equal(goalHit({ baseline: 37, target: 50, current: 49 }), false);
  assert.equal(goalHit({ baseline: 38000, target: 0, current: 0 }), true); // borrowing repaid
  assert.equal(goalHit({ baseline: 38000, target: 0, current: 39000 }), false);
  // "Hold cash above £15k" starts above its target: its figures look like "cut to 15k", so a fall
  // through it must not be celebrated (nor "cut the share to 60%", which can't be told apart).
  assert.equal(goalHit({ baseline: 20000, target: 15000, current: 13500 }), false);
  assert.equal(goalHit({ baseline: 64.9, target: 60, current: 59 }), false);
  assert.equal(goalHit({ baseline: null, target: 0, current: 0 }), true); // no missed days
  assert.equal(goalHit({ baseline: null, target: 0, current: 2 }), false);
  assert.equal(goalHit({ baseline: -0.98, target: 0, current: 3.06 }), true); // back above zero
  assert.equal(goalHit({ baseline: 10, target: 30, current: null }), false);
});

test('hit date: the day the target was first reached, kept while it stays reached, never today by default', (t) => {
  const { db, tasks } = setup();
  tasks.stop();
  const hc = brandId(db);
  t.mock.timers.enable({ apis: ['Date'], now: at('2026-12-02T09:00:00Z') });
  const g = goalSet(db, hc, { horizon: 'quarter', title: '50 listings live', unit: 'listings', baseline: 37, target: 50, current: 40 });
  assert.equal(g.hit, false);
  assert.equal(g.hit_at, null);
  t.mock.timers.setTime(at('2026-12-05T08:00:00Z'));
  assert.equal(goalSet(db, hc, { id: g.id, current: 52 }).hit_at, '2026-12-05T08:00:00.000Z');
  t.mock.timers.setTime(at('2026-12-12T08:00:00Z'));
  const later = goalSet(db, hc, { id: g.id, current: 61 }); // a newer figure, still past the target
  assert.equal(later.hit_at, '2026-12-05T08:00:00.000Z');
  assert.equal(later.current_at, '2026-12-12T08:00:00.000Z');
  assert.equal(goalSet(db, hc, { id: g.id, title: '50 listings live on the sites' }).hit_at, '2026-12-05T08:00:00.000Z'); // other edits keep it
  t.mock.timers.setTime(at('2026-12-13T08:00:00Z'));
  assert.equal(goalSet(db, hc, { id: g.id, current: 45 }).hit_at, null); // fell back short
  t.mock.timers.setTime(at('2026-12-14T08:00:00Z'));
  assert.equal(goalSet(db, hc, { id: g.id, current: 50 }).hit_at, '2026-12-14T08:00:00.000Z'); // reached again
  // Marked met: the day it was marked, kept through later edits, gone if it is reopened.
  t.mock.timers.setTime(at('2026-12-15T10:00:00Z'));
  assert.equal(goalSet(db, hc, { id: g.id, status: 'met' }).met_at, '2026-12-15T10:00:00.000Z');
  t.mock.timers.setTime(at('2026-12-16T10:00:00Z'));
  assert.equal(goalSet(db, hc, { id: g.id, basis: 'Counted from the sites' }).met_at, '2026-12-15T10:00:00.000Z');
  assert.equal(goalSet(db, hc, { id: g.id, status: 'active' }).met_at, null);
});

test('goals already at their target when the dates were added are dated by their stored figure', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE tasks (id INTEGER PRIMARY KEY, brand_id INTEGER, status TEXT); CREATE TABLE task_types (id INTEGER PRIMARY KEY, enabled INTEGER);');
  db.exec(`CREATE TABLE goals (id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER NOT NULL, horizon TEXT NOT NULL, title TEXT NOT NULL, measure TEXT NOT NULL DEFAULT '', unit TEXT NOT NULL DEFAULT '', baseline REAL, baseline_source TEXT NOT NULL DEFAULT '', target REAL, current REAL, current_at INTEGER, source TEXT NOT NULL DEFAULT '', due_on TEXT, parent_id INTEGER, status TEXT NOT NULL DEFAULT 'active', basis TEXT NOT NULL DEFAULT '', pos INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
  const add = db.prepare('INSERT INTO goals (brand_id, horizon, title, baseline, target, current, current_at, status, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 1, ?)');
  add.run('quarter', 'Listings', 37, 50, 109, at('2026-12-14T07:19:00Z'), 'active', at('2026-12-14T07:19:00Z'));
  add.run('quarter', 'Hold cash above £15k', 20000, 15000, 13500, at('2026-12-14T07:18:00Z'), 'active', at('2026-12-14T07:18:00Z'));
  add.run('quarter', 'Sales', 100, 200, 150, at('2026-12-10T07:18:00Z'), 'active', at('2026-12-10T07:18:00Z'));
  add.run('1y', 'Marked met', 0, 1, 1, at('2026-11-30T07:18:00Z'), 'met', at('2026-12-01T09:00:00Z'));
  setupGoals(db);
  const rows = Object.fromEntries(db.prepare('SELECT title, hit_at, met_at FROM goals').all().map((r) => [r.title, r]));
  assert.equal(rows.Listings.hit_at, at('2026-12-14T07:19:00Z'));
  assert.equal(rows['Hold cash above £15k'].hit_at, null);
  assert.equal(rows.Sales.hit_at, null);
  assert.equal(rows['Marked met'].met_at, at('2026-12-01T09:00:00Z'));
  setupGoals(db); // again: nothing changes
  assert.equal(db.prepare("SELECT hit_at FROM goals WHERE title = 'Listings'").get().hit_at, at('2026-12-14T07:19:00Z'));
});

test('workspace page: a hit goal shows a full bar, a tick and its day; figures say when they were set; met goals fold away', (t) => {
  const { db, tasks } = setup();
  tasks.stop();
  const hc = brandId(db);
  t.mock.timers.enable({ apis: ['Date'], now: at('2026-12-05T08:00:00Z') });
  const hit = goalSet(db, hc, { horizon: 'quarter', title: '50 listings live', unit: 'listings', baseline: 37, target: 50, current: 52 });
  t.mock.timers.setTime(at('2026-12-12T08:00:00Z'));
  goalSet(db, hc, { id: hit.id, current: 61 });
  const going = goalSet(db, hc, { horizon: 'quarter', title: '30 shop orders a month', unit: 'orders', baseline: 10, target: 30, current: 20 });
  const met = goalSet(db, hc, { horizon: 'quarter', title: 'First tender in', unit: 'bids', target: 1, current: 1 });
  t.mock.timers.setTime(at('2026-12-13T16:00:00Z'));
  goalSet(db, hc, { id: met.id, status: 'met' });
  const yearMet = goalSet(db, hc, { horizon: '1y', title: 'Year goal done early', target: 2, current: 2, status: 'met' });
  t.mock.timers.reset();
  const w = workspaceData(db, findWorkspace(db, 'hc'), { ov: overview(db) });
  assert.deepEqual(w.met.map((g) => g.id), [yearMet.id, met.id]); // newest marked first (same moment: newest goal first)
  assert.ok(!w.strategy.goals.some((g) => g.id === met.id), 'a met goal is not a live goal');
  const html = planHtml(w.strategy, { nowMs: at('2026-12-14T12:00:00Z'), met: w.met });
  const row = (id) => html.slice(html.indexOf(`data-goal="${id}"`), html.indexOf('</div></div>', html.indexOf(`data-goal="${id}"`)));
  assert.match(row(hit.id), /class="goal-hit"><svg[^]*?<\/svg>Hit 5 Dec<\/span>/);
  assert.match(row(hit.id), /<div class="goal-bar"><i style="width:100%"><\/i><\/div>/);
  assert.match(row(hit.id), /61 of 50 listings \(from 37\) <span class="g-asof">as of 12 Dec<\/span>/);
  assert.doesNotMatch(row(hit.id), /goal-pct|No work linked|by 31 Mar/); // nothing left to chase on a goal already won
  assert.match(row(going.id), /No work linked/);
  assert.match(row(going.id), /<span class="goal-pct">50%<\/span>/);
  assert.match(row(going.id), /as of 12 Dec/);
  assert.doesNotMatch(row(going.id), /goal-hit/);
  // Met goals: folded under their own horizon, each with its day.
  const quarter = html.slice(html.indexOf('This quarter'), html.indexOf('This year'));
  assert.match(quarter, /<details class="goal-met"><summary>Met <span class="sec-n">1<\/span>/);
  assert.match(quarter, new RegExp(`<details class="goal-met">[^]*data-goal="${met.id}"[^]*Met 13 Dec`));
  assert.doesNotMatch(quarter, /<details class="goal-met" open/);
  const year = html.slice(html.indexOf('This year'));
  assert.match(year, new RegExp(`<details class="goal-met">[^]*data-goal="${yearMet.id}"`), 'a horizon with only met goals still shows');
  // The Overview card: N hit beside the goals this quarter (a met quarter goal counts too).
  assert.match(goalsGlance(w.strategy, w.met), /<span class="ws-goals-row"><span>2 goals this quarter · 75% of the way<\/span><span class="ws-hit"><svg[^]*?<\/svg>2 hit<\/span><\/span>/);
  assert.doesNotMatch(goalsGlance(w.strategy, []).replace(/2 goals/, ''), /0 hit/);
  assert.equal(metGoalsOf(db, hc).length, 2);
});

test('scorecard: a bar and tick only for numbers that count up; borrowing paid down to 0 gets neither', () => {
  const { db, tasks } = setup();
  tasks.stop();
  const group = 0;
  const up = goalSet(db, group, { horizon: 'quarter', title: '50 listings live', unit: 'listings', baseline: 37, target: 50, current: 109 });
  const repay = goalSet(db, group, { horizon: 'quarter', title: 'Repay the loan', unit: '£', baseline: 38000, target: 0, current: 39000 });
  const quotes = goalSet(db, group, { horizon: 'quarter', title: 'Win a quarter of quotes', unit: 'percent', baseline: 16.7, target: 25, current: 0 });
  const links = goalSet(db, group, { horizon: 'quarter', title: '360 links', unit: 'links', baseline: 45, target: 360, current: 33 });
  const card = [
    { name: 'Directory listings live', unit: 'listings', target: 50, current: 109, goal: up.id },
    { name: 'Outside borrowing (loan + card)', unit: '£', target: 0, current: 39000, goal: repay.id },
    { name: 'Cash kept', unit: '£', target: 10000, current: 13500, goal: repay.id }, // a £ figure under a falling £ goal: no way to tell, so none
    { name: 'Mean first reply to customers', unit: 'hours', target: 2, current: 6.8, goal: quotes.id },
    { name: 'New followed links, last 4 weeks', unit: 'links', target: 90, current: 72, goal: links.id },
    { name: 'No goal', unit: 'orders', target: 5, current: 2, goal: null },
  ];
  const goal = (id) => [up, repay, quotes, links].find((g) => g.id === id) || null;
  assert.deepEqual(card.map((c) => scoreCountsUp(c, goal(c.goal))), [true, false, false, false, true, false]);
  assert.equal(scoreProgress(card[0], up), 1);
  assert.equal(scoreProgress(card[4], links), 0.8);
  assert.equal(sameMeasure('clicks', 'clicks a month'), true);
  assert.equal(sameMeasure('% claimed', '% claimed'), true);
  assert.equal(sameMeasure('hours', 'percent'), false);
  assert.equal(sameMeasure('a week', 'clients'), false);
  // On the page, through the real scorecard and plan.
  for (const c of card) db.prepare('INSERT INTO scorecard (brand_id, name, unit, target, current, as_of, goal_id, pos, updated_at) VALUES (0, ?, ?, ?, ?, ?, ?, 0, 1)').run(c.name, c.unit, c.target, c.current, '2026-12-14', c.goal);
  const html = planHtml(getStrategy(db, 0), { nowMs: at('2026-12-14T12:00:00Z') });
  const row = (name) => {
    const i = html.indexOf(`<span>${name.replace(/&/g, '&amp;')}</span>`);
    return html.slice(html.lastIndexOf('<div class="score-r', i), html.indexOf('</div>', i));
  };
  assert.match(row('Directory listings live'), /class="score-r is-hit"[^]*<b><svg[^]*<\/svg>109 listings<\/b><span class="goal-bar"><i style="width:100%">/);
  for (const name of ['Outside borrowing (loan + card)', 'Cash kept', 'Mean first reply to customers', 'No goal']) {
    assert.doesNotMatch(row(name), /goal-bar|is-hit|<svg/, name);
  }
  assert.match(row('New followed links, last 4 weeks'), /<span class="goal-bar"><i style="width:80%">/);
  assert.doesNotMatch(row('New followed links, last 4 weeks'), /is-hit/);
});

test('week start: Monday 00:00 UK time, either side of the clocks changing', () => {
  assert.equal(weekStart(at('2026-12-14T00:00:00Z')), at('2026-12-14T00:00:00Z')); // Monday midnight (GMT)
  assert.equal(weekStart(at('2026-12-13T23:59:59Z')), at('2026-12-07T00:00:00Z')); // Sunday night is last week
  assert.equal(weekStart(at('2026-12-20T23:30:00Z')), at('2026-12-14T00:00:00Z'));
  // Summer time: Monday 00:00 BST is 23:00 UTC on the Sunday.
  assert.equal(weekStart(at('2026-06-14T23:30:00Z')), at('2026-06-14T23:00:00Z')); // 00:30 BST Monday 15 Jun
  assert.equal(weekStart(at('2026-06-14T22:30:00Z')), at('2026-06-07T23:00:00Z')); // 23:30 BST Sunday
  // The week the clocks go forward (Sunday 29 Mar 2026) and back (Sunday 25 Oct 2026).
  assert.equal(weekStart(at('2026-03-29T12:00:00Z')), at('2026-03-23T00:00:00Z'));
  assert.equal(weekStart(at('2026-03-30T08:00:00Z')), at('2026-03-29T23:00:00Z'));
  assert.equal(weekStart(at('2026-10-25T12:00:00Z')), at('2026-10-18T23:00:00Z'));
  assert.equal(weekStart(at('2026-10-26T08:00:00Z')), at('2026-10-26T00:00:00Z'));
});

test('done this week: tasks moved to Done since Monday 00:00 UK, by every path; test tasks and routine runs left out', async () => {
  const { db, tasks } = setup();
  tasks.stop();
  const mk = async (title) => (await tasks.create({ brand: 'HC', title, brief: 'b', start: false })).ref;
  const refs = [];
  for (const x of ['Sunday night', 'Monday first thing', 'Wednesday', 'Reopened', 'Test task', 'Still working', 'A routine run']) refs.push(await mk(x));
  const done = (ref, iso) => db.prepare("UPDATE tasks SET status = 'done', updated_at = ? WHERE ref = ?").run(at(iso), ref);
  done(refs[0], '2026-12-13T23:59:00Z'); // Sunday 23:59 UK: last week
  done(refs[1], '2026-12-14T00:00:00Z'); // Monday 00:00 UK: this week
  done(refs[2], '2026-12-16T15:00:00Z');
  done(refs[3], '2026-12-08T10:00:00Z'); // done last week, reopened, done again this week
  db.prepare("UPDATE tasks SET status = 'working', updated_at = ? WHERE ref = ?").run(at('2026-12-15T09:00:00Z'), refs[3]);
  done(refs[3], '2026-12-15T11:00:00Z');
  db.prepare('UPDATE tasks SET test = 1 WHERE ref = ?').run(refs[4]);
  done(refs[4], '2026-12-15T11:00:00Z');
  db.prepare("UPDATE tasks SET run_key = 'job:1' WHERE ref = ?").run(refs[6]); // a routine's run closes itself: not counted
  done(refs[6], '2026-12-15T11:00:00Z');
  // A Done task changed later (a summary edit) keeps the day it was finished.
  db.prepare("UPDATE tasks SET summary = 'tidied', updated_at = ? WHERE ref = ?").run(at('2026-12-15T12:00:00Z'), refs[0]);
  const doneAt = (ref) => db.prepare('SELECT done_at FROM tasks WHERE ref = ?').get(ref).done_at;
  assert.equal(doneAt(refs[0]), at('2026-12-13T23:59:00Z'));
  assert.equal(doneAt(refs[3]), at('2026-12-15T11:00:00Z'));
  assert.equal(doneAt(refs[5]), null);
  const monday = weekStart(at('2026-12-17T12:00:00Z'));
  assert.equal(doneSince(db, monday), 3);
  // The app's own Approve path records it too.
  const ref = await mk('Approved');
  tasks.update(ref, { status: 'review', result: 'Done it', purpose: 'Asked for it', next_step: 'nothing' });
  tasks.approve(ref);
  assert.ok(doneAt(ref) >= Date.now() - 60_000);
  assert.equal(doneSince(db, monday), 4);
  // The Overview tile says it, next to Working.
  const d = dashboardData(db, { ov: overview(db), nowMs: at('2026-12-17T12:00:00Z') });
  assert.equal(d.doneWeek, 4);
  assert.match(dashboardHtml(d), /<span class="dash-l">Working<\/span><\/a><a class="dash-tile t-done" href="\/\?tab=done"><span class="dash-n">4<\/span><span class="dash-l">Done this week<\/span>/);
});

test('wins: goals hit, goals met and projects finished, newest first, grouped by week, earlier weeks folded', (t) => {
  const { db, tasks } = setup();
  tasks.stop();
  const hc = brandId(db);
  const sc = brandId(db, 'SC');
  const when = (iso) => t.mock.timers.setTime(at(iso));
  t.mock.timers.enable({ apis: ['Date'], now: at('2026-10-01T09:00:00Z') });
  const goal = (b, title) => goalSet(db, b, { horizon: 'quarter', title, unit: 'x', target: 10, current: 1 });
  const g1 = goal(hc, 'Hit on Monday');
  const g2 = goal(sc, 'Hit on Sunday night');
  const g3 = goal(0, 'Group goal met');
  const g4 = goal(hc, 'Hit long ago');
  const g5 = goal(hc, 'Dropped after hitting');
  when('2026-12-14T00:05:00Z'); goalSet(db, hc, { id: g1.id, current: 10 });
  when('2026-12-13T23:50:00Z'); goalSet(db, sc, { id: g2.id, current: 11 });
  when('2026-12-02T10:00:00Z'); goalSet(db, 0, { id: g3.id, current: 10 });
  when('2026-12-03T10:00:00Z'); goalSet(db, 0, { id: g3.id, status: 'met' });
  when('2026-10-05T10:00:00Z'); goalSet(db, hc, { id: g4.id, current: 12 });
  when('2026-12-15T10:00:00Z'); goalSet(db, hc, { id: g5.id, current: 12 });
  goalSet(db, hc, { id: g5.id, status: 'dropped' });
  t.mock.timers.reset();
  db.prepare("INSERT INTO projects (brand_id, name, slug, status, created_at, updated_at, finished_at) VALUES (?, 'Show stand build', 'show-stand-build', 'finished', 1, 1, ?)").run(sc, at('2026-12-16T09:00:00Z'));
  db.prepare("INSERT INTO projects (brand_id, name, slug, status, created_at, updated_at, finished_at) VALUES (?, 'Old site', 'old-site', 'finished', 1, 1, ?)").run(hc, at('2026-11-10T09:00:00Z'));
  db.prepare("INSERT INTO projects (brand_id, name, slug, status, created_at, updated_at) VALUES (?, 'Waiting for approval', 'awaiting', 'review', 1, 1)").run(hc);
  const weeks = winsOf(db, { ov: overview(db) });
  const flat = weeks.map((w) => [new Date(w.start).toISOString().slice(0, 10), w.items.map((it) => `${it.kind}:${it.title}`)]);
  assert.deepEqual(flat, [
    ['2026-12-14', ['finished:Show stand build', 'hit:Hit on Monday']],
    ['2026-12-07', ['hit:Hit on Sunday night']],
    ['2026-11-30', ['met:Group goal met', 'hit:Group goal met']],
    ['2026-11-09', ['finished:Old site']],
    ['2026-10-04', ['hit:Hit long ago']], // Monday 5 Oct 00:00 BST
  ]);
  assert.equal(weeks[0].items[1].href.startsWith('/w/'), true);
  assert.equal(weeks[0].items[0].href, '/projects/show-stand-build');
  assert.equal(weeks[2].items[0].workspace, 'Group');
  const html = winsHtml(weeks, at('2026-12-17T12:00:00Z'));
  const labels = [...html.matchAll(/<h3 class="win-wk">([^<]+)<\/h3>/g)].map((m) => m[1]);
  assert.deepEqual(labels, ['This week', 'Last week', 'Week of 30 Nov', 'Week of 9 Nov', 'Week of 5 Oct']);
  // The latest four weeks show; the fifth is behind Earlier weeks.
  const fold = html.indexOf('<details class="ov-all win-more">');
  assert.ok(fold > html.indexOf('Week of 9 Nov') && fold < html.indexOf('Week of 5 Oct'));
  assert.match(html, /Project finished · /);
  assert.match(winsHtml([]), /No goals hit or projects finished yet\./);
  const d = dashboardData(db, { ov: overview(db), nowMs: at('2026-12-17T12:00:00Z') });
  assert.match(dashboardHtml(d), /<section class="sec dash-sec dash-wins"><h2 class="sec-h">[^]*Wins<\/h2>/);
});
