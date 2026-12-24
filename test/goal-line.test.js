// A goal that means "stay above" or "stay below" a line (its aim) is on track while its figure holds the
// line and behind, then missed once its date has passed, when it doesn't. It never shows a percentage of
// the way, is never counted as hit, and says the same on the page, the Overview and in run instructions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';
import * as goals from '../src/goals.js';
import { getStrategy, strategyText } from '../src/strategy.js';
import { dashboardHtml, goalsGlance, planHtml, strategyBox } from '../src/views.js';
import { dashboardData, winsOf } from '../src/dashboard.js';
import { overview } from '../src/projects.js';

const { goalHit, goalLine, goalSet, goalState, progressOf, scoreCountsUp, setupGoals } = goals;
const brandId = (db, key = 'HC') => db.prepare('SELECT id FROM brands WHERE key = ?').get(key).id;
const at = (iso) => Date.parse(iso);
const CASH = { horizon: 'quarter', title: 'Hold cash above £15k', unit: '£', baseline: 19747, target: 15000, current: 13681, due_on: '2027-01-31', aim: 'stay_above' };
const rowOf = (html, id) => html.slice(html.indexOf(`data-goal="${id}"`), html.indexOf('</div></div>', html.indexOf(`data-goal="${id}"`)));

test('a line to stay above: behind when under it, on track at or over it, missed once its date has passed', () => {
  const day = at('2026-12-24T12:00:00Z');
  assert.equal(goalState(CASH, day), 'behind');
  assert.equal(goalState({ ...CASH, current: 15000 }, day), 'on track');
  assert.equal(goalState({ ...CASH, current: 18000 }, day), 'on track');
  assert.equal(goalState(CASH, at('2027-01-31T20:00:00Z')), 'behind'); // its last day still counts
  assert.equal(goalState(CASH, at('2027-02-01T09:00:00Z')), 'missed');
  assert.equal(goalState({ ...CASH, current: null }, day), null);
  const days = { title: 'No day missed', baseline: null, target: 0, current: 0, aim: 'stay_below' };
  assert.equal(goalState(days, day), 'on track');
  assert.equal(goalState({ ...days, current: 2 }, day), 'behind');
  for (const g of [CASH, { ...CASH, current: 18000 }, days, { ...days, current: 2 }]) {
    assert.equal(goalHit(g), false, 'holding a line is not a win until its date');
    assert.equal(progressOf(g), null, 'there is no way to be part of the way to staying put');
  }
  assert.equal(goalState({ baseline: 10, target: 30, current: 20 }, day), null); // an ordinary goal has no such state
});

test('ordinary goals read as before; one said to come down to a figure is hit when it gets there', () => {
  assert.equal(progressOf({ baseline: 38000, target: 0, current: 19000 }), 0.5);
  assert.equal(goalHit({ baseline: 38000, target: 0, current: 0 }), true);
  assert.equal(progressOf({ baseline: 65, target: 60, current: 65 }), 0);
  assert.equal(goalHit({ baseline: 65, target: 60, current: 59 }), false); // not said: can't be told from a floor
  assert.equal(goalHit({ baseline: 65, target: 60, current: 59, aim: 'reach' }), true);
  assert.equal(goalHit({ baseline: 65, target: 60, current: 61, aim: 'reach' }), false);
});

test('page, Overview, wins and run instructions all say a line is held or not', (t) => {
  const { db, tasks } = setup();
  tasks.stop();
  const hc = brandId(db);
  t.mock.timers.enable({ apis: ['Date'], now: at('2026-12-24T12:00:00Z') });
  const cash = goalSet(db, hc, CASH);
  const orders = goalSet(db, hc, { horizon: 'quarter', title: '30 orders a month', unit: 'orders', baseline: 10, target: 30, current: 20 });
  const days = goalSet(db, hc, { horizon: 'quarter', title: 'No day missed', unit: 'missed days', target: 0, current: 0, aim: 'stay_below' });
  assert.deepEqual([cash.state, cash.progress, cash.hit, cash.hit_at, cash.aim], ['behind', null, false, null, 'stay_above']);
  let s = getStrategy(db, hc);
  let html = planHtml(s);
  assert.match(rowOf(html, cash.id), /<span class="goal-state behind">Behind<\/span>/);
  assert.match(rowOf(html, cash.id), /£13,681 now, keep at £15,000 or more · £1,319 short/);
  assert.doesNotMatch(rowOf(html, cash.id), /goal-bar|goal-pct|goal-hit|100%/);
  assert.match(rowOf(html, days.id), /<span class="goal-state">On track<\/span>/);
  assert.match(rowOf(html, days.id), /0 missed days now, keep at 0/);
  assert.match(rowOf(html, orders.id), /<span class="goal-pct">50%<\/span>/);
  assert.match(strategyBox(s), /keep at £15,000 or more/);
  // The Overview card: the average is of the goals that have a way to go; the broken line is said.
  assert.match(goalsGlance(s), /3 goals this quarter · 50% of the way<\/span><span class="ws-behind">1 behind<\/span>/);
  assert.doesNotMatch(goalsGlance(s), / hit</);
  assert.match(dashboardHtml(dashboardData(db, { ov: overview(db) })), /1 behind/);
  assert.deepEqual(winsOf(db, { ov: overview(db) }), []);
  assert.equal(goalLine(cash), `${cash.id}: Hold cash above £15k (stay at or above 15,000 £ by 2027-01-31; now 13,681 £, behind)`);
  assert.match(strategyText(s), /stay at or below 0 missed days; now 0 missed days, on track/);
  // Back over the line, then past its date with the line broken.
  assert.equal(goalSet(db, hc, { id: cash.id, current: 16000 }).state, 'on track');
  s = getStrategy(db, hc);
  assert.match(rowOf(planHtml(s), cash.id), /On track/);
  assert.doesNotMatch(goalsGlance(s), /behind/);
  goalSet(db, hc, { id: cash.id, current: 14000 });
  t.mock.timers.setTime(at('2027-02-02T12:00:00Z'));
  assert.match(rowOf(planHtml(getStrategy(db, hc)), cash.id), /<span class="goal-state behind">Missed<\/span>/);
});

test('saying a goal is a line takes back a hit it was wrongly given; a scorecard bar never counts up to a line', () => {
  const { db, tasks } = setup();
  tasks.stop();
  const hc = brandId(db);
  const g = goalSet(db, hc, { horizon: 'quarter', title: 'No day missed', unit: 'missed days', target: 0, current: 0 });
  assert.equal(g.hit, true);
  assert.ok(g.hit_at);
  const line = goalSet(db, hc, { id: g.id, aim: 'stay_below' });
  assert.equal(line.hit, false);
  assert.equal(db.prepare('SELECT hit_at FROM goals WHERE id = ?').get(g.id).hit_at, null);
  assert.deepEqual(winsOf(db, { ov: overview(db) }), []);
  assert.equal(goalSet(db, hc, { id: g.id, current: 1 }).aim, 'stay_below'); // a new figure keeps it
  assert.equal(scoreCountsUp({ target: 15000, unit: '£' }, { baseline: 12000, target: 15000, unit: '£', aim: 'stay_above' }), false);
  setupGoals(db); // again: nothing changes
  assert.equal(db.prepare('SELECT aim FROM goals WHERE id = ?').get(g.id).aim, 'stay_below');
});
