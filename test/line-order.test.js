import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inboxHtml, projectColumn, taskRow } from '../src/views.js';

// Tasks waiting in line for a run slot are listed below the work going now, in the order
// they will start (the next to run at the top), and look different from it.

const now = Date.now();
const t = (id, title, extra = {}) => ({ id, ref: `SYS-${id}`, title, status: 'working', summary: `${title} summary`, tags: [], updated_at: now - id * 1000, ...extra });

// The line as the slots give it: task id -> place.
const places = new Map([
  [3, { taskId: 3, position: 2, held: false }],
  [1, { taskId: 1, position: 1, held: false }],
  [5, { taskId: 5, position: 3, held: true, claudeOut: true }],
]);
const placeOf = (task) => places.get(task.id) || null;

function working(list) {
  return inboxHtml({ groups: { working: list, needs_you: [], waiting: [], done: [], review: [] }, counts: { working: list.length }, tab: 'working', optionsOf: () => [], nowOf: (x) => (placeOf(x) ? 'Waiting for a free slot' : 'doing it'), placeOf });
}

test('Working tab: active tasks first, then the line in run order with the next to run at the top', () => {
  // Newest-updated first in the list as given (the queued ones are mixed in among the active).
  const list = [t(1, 'Queued first'), t(2, 'Active A'), t(3, 'Queued second'), t(4, 'Active B'), t(5, 'Queued held')];
  const html = working(list);
  const order = [...html.matchAll(/data-task="(SYS-\d+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ['SYS-2', 'SYS-4', 'SYS-1', 'SYS-3', 'SYS-5']);
  const at = (s) => html.indexOf(s);
  assert.ok(at('In line · in the order they will start') > at('data-task="SYS-4"'), 'heading sits below the active tasks');
  assert.ok(at('In line · in the order they will start') < at('data-task="SYS-1"'), 'heading sits above the line');
  // Active rows keep the live look; queued rows are marked, numbered and say where they stand.
  assert.match(html, /class="row is-live[^"]*" href="\/t\/SYS-2"/);
  assert.match(html, /class="row is-queued[^"]*" href="\/t\/SYS-1"/);
  assert.match(html, /Next to run · Queued first summary/);
  assert.match(html, /2nd in line · Queued second summary/);
  assert.match(html, /Waiting for a free Claude account/);
  assert.doesNotMatch(html, /allowance is low/);
  assert.match(html, /<span class="line-pos" title="Next to run">1<\/span>/);
  assert.match(html, /<span class="line-pos held"[^>]*>3<\/span>/);
  assert.doesNotMatch(html, /Now: Waiting for a free slot/);
});

test('Working tab with nobody in line is unchanged; one in line reads naturally', () => {
  const none = working([t(2, 'Active A'), t(4, 'Active B')]);
  assert.doesNotMatch(none, /In line|is-queued|line-pos/);
  const one = working([t(1, 'Queued first'), t(2, 'Active A')]);
  assert.match(one, /In line · starts when a slot frees/);
});

test('Waiting tab rows that are in line say so; Done rows never do', () => {
  const waitHtml = inboxHtml({ groups: { working: [], needs_you: [], waiting: [t(3, 'Waiting one', { status: 'waiting' })], done: [t(1, 'Done one', { status: 'done' })], review: [] }, counts: {}, tab: 'waiting', optionsOf: () => [], nowOf: () => null, placeOf });
  assert.match(waitHtml, /is-queued[^"]*" href="\/t\/SYS-3"/);
  assert.doesNotMatch(waitHtml.slice(waitHtml.indexOf('data-panel="done"')), /is-queued/);
});

test('project page: queued tasks get their own In line section below Open tasks, in run order', () => {
  const p = { name: 'TechTeamUp', slug: 'ttu', brand_name: 'Systems', brand_slug: 'systems', status: 'active', coming: [] };
  const open = [t(1, 'Queued first'), t(2, 'Active A'), t(3, 'Queued second'), t(6, 'Asks you', { status: 'needs_you', needs: 'Pick one' })];
  const html = projectColumn({ p, open, placeOf });
  const at = (s) => html.indexOf(s);
  assert.ok(at('Open tasks <span class="sec-n">1</span>') > 0);
  assert.ok(at('In line <span class="sec-n">2</span>') > at('Active A'));
  assert.ok(at('Queued first') > at('In line <span class="sec-n">2</span>') && at('Queued second') > at('Queued first'));
  assert.ok(at('Asks you') < at('Open tasks <span class="sec-n">1</span>'), 'a task that needs the owner stays under Needs you');
});

test('a row with no place is exactly as before', () => {
  const r = taskRow(t(2, 'Active A'), { now: 'doing it' });
  assert.match(r, /Now: doing it/);
  assert.doesNotMatch(r, /is-queued|line-pos/);
});

// The In line list draws from the line itself. A task waiting in line whose status is not
// Working (a Done or Review task the owner wrote to stays so until its turn starts) used to hold a
// place but never show, so the visible list started at "3rd in line". It shows now, in its place.
test('Working tab: a Done or Review task waiting in line shows in its place, so the list reads from 1st', () => {
  const doneQueued = t(1, 'Done but queued', { status: 'done' });
  const reviewQueued = t(3, 'Review but queued', { status: 'review' });
  const list = [t(2, 'Active A'), t(5, 'Queued held')];
  const html = inboxHtml({ groups: { working: list, needs_you: [], waiting: [], done: [doneQueued], review: [reviewQueued] }, counts: { working: list.length }, tab: 'working', optionsOf: () => [], nowOf: () => null, placeOf, lineTasks: [doneQueued, reviewQueued, list[1]] });
  const panel = html.slice(html.indexOf('data-panel="working"'), html.indexOf('data-panel="waiting"'));
  const order = [...panel.matchAll(/data-task="(SYS-\d+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ['SYS-2', 'SYS-1', 'SYS-3', 'SYS-5']);
  const badges = [...panel.matchAll(/<span class="line-pos[^"]*"[^>]*>(\d+)<\/span>/g)].map((m) => Number(m[1]));
  assert.deepEqual(badges, [1, 2, 3], 'badges run 1, 2, 3 with nothing ahead left out');
  assert.match(panel, /Next to run · Done but queued summary/);
  assert.match(panel, /2nd in line · Review but queued summary/);
  // The Working tab count includes the two that joined it.
  assert.match(html, /id="tab-working"[^>]*>.*?<span class="tab-n">4<\/span>/s);
});

test('Working tab with only a Done task in line still shows the line, not the empty message', () => {
  const doneQueued = t(1, 'Done but queued', { status: 'done' });
  const html = inboxHtml({ groups: { working: [], needs_you: [], waiting: [], done: [doneQueued], review: [] }, counts: {}, tab: 'working', optionsOf: () => [], nowOf: () => null, placeOf, lineTasks: [doneQueued] });
  const panel = html.slice(html.indexOf('data-panel="working"'), html.indexOf('data-panel="waiting"'));
  assert.match(panel, /In line · starts when a slot frees/);
  assert.match(panel, /Next to run · Done but queued summary/);
});

test('project page: a Done task waiting in line goes in the In line section in its place', () => {
  const p = { name: 'TechTeamUp', slug: 'ttu', brand_name: 'Systems', brand_slug: 'systems', status: 'active', coming: [] };
  const open = [t(2, 'Active A'), t(3, 'Queued second')];
  const doneQueued = t(1, 'Done but queued', { status: 'done' });
  const html = projectColumn({ p, open, placeOf, lineTasks: [doneQueued, open[1]] });
  const at = (s) => html.indexOf(s);
  assert.ok(at('In line <span class="sec-n">2</span>') > 0);
  assert.ok(at('Done but queued') > at('In line <span class="sec-n">2</span>') && at('Queued second') > at('Done but queued'));
});
