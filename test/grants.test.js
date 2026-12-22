import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { endOfUkDay, parseGrantTap } from '../src/grants.js';
import { classifyAnswer } from '../src/feedback.js';
import { taskTop } from '../src/views.js';
import { setup } from './helpers.js';

const decisions = (db) => db.prepare('SELECT outcome, answer, via FROM decisions ORDER BY id').all();

test('endOfUkDay is the next UK midnight, in summer and winter time', () => {
  const winter = Date.parse('2026-11-10T09:00:00Z');
  assert.equal(new Date(endOfUkDay(winter)).toISOString(), '2026-11-11T00:00:00.000Z');
  const summer = Date.parse('2026-07-10T22:30:00Z'); // 23:30 BST
  assert.equal(new Date(endOfUkDay(summer)).toISOString(), '2026-07-10T23:00:00.000Z');
  const clocksBack = Date.parse('2026-10-25T08:00:00Z'); // the day BST ends
  assert.equal(new Date(endOfUkDay(clocksBack)).toISOString(), '2026-10-26T00:00:00.000Z');
});

test('a standing-approval tap is read as that scope and counts as accepted', () => {
  assert.deepEqual(parseGrantTap('Go ahead for all of this task: Send the email', 'Send the email'), { scope: 'task', action: 'Send the email' });
  assert.deepEqual(parseGrantTap('go ahead for today: send the email.', 'Send the email'), { scope: 'today', action: 'Send the email' });
  assert.equal(parseGrantTap('Go ahead: Send the email', 'Send the email'), null);
  assert.equal(parseGrantTap('Go ahead for all of this task: Publish it', 'Send the email'), null);
  assert.equal(classifyAnswer({ action: 'Send the email' }, 'Go ahead for today: Send the email').outcome, 'accepted');
});

test('the wider button shows only when offered, and is refused without an action', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Follow-ups', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Approve the follow-up to Dan', context: 'To: dan@x', action: 'Send the email' });
  const html = taskTop(getTask(db, 'SC-1'), { running: false, options: [] });
  assert.ok(!html.includes('for all of this task'));
  tasks.update('SC-1', { status: 'needs_you', needs: 'Approve the follow-up to Dan', context: 'To: dan@x', action: 'Send the email', grant: 'task' });
  assert.throws(() => tasks.update('SC-1', { status: 'needs_you', needs: 'Which?', options: ['A', 'B'], grant: 'task' }), /grant goes with action/);
  assert.throws(() => tasks.update('SC-1', { status: 'needs_you', needs: 'x', action: 'Send the email', grant: 'forever' }), /grant is "task"/);
});

test('after a for-all-of-this-task tap, the same action is approved without asking; others still ask; Stop ends it', async (t) => {
  const { db, tasks, adapter } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Follow-ups', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'Other task', brief: 'b', start: false });

  tasks.update('SC-1', { status: 'needs_you', needs: 'Approve the follow-up to Dan', context: 'To: dan@x', action: 'Send the email', grant: 'task' });
  const card = taskTop(getTask(db, 'SC-1'), { running: false, options: [] });
  assert.ok(card.includes('value="Go ahead for all of this task: Send the email"'), 'wider button on the card');
  assert.ok(card.includes('>Yes to all on this task<'), 'wider button label');

  await tasks.message('SC-1', 'Go ahead for all of this task: Send the email');
  let task = getTask(db, 'SC-1');
  assert.equal(task.status, 'working');
  assert.equal(task.grants.length, 1);
  assert.equal(task.grants[0].scope, 'task');
  const sent = adapter.runs.at(-1)?.input || db.prepare('SELECT text FROM queued ORDER BY id DESC').get()?.text || '';
  assert.match(String(sent), /said yes to "Send the email" for the rest of this task/);

  // The next follow-up: approved by the app, no card, no alert.
  const r = tasks.update('SC-1', { status: 'needs_you', summary: 'Second follow-up ready', needs: 'Approve the follow-up to Sue', context: 'To: sue@x', action: 'Send the email' });
  assert.match(r.approved_by_standing_approval, /approved "Send the email" for all of this task/);
  task = getTask(db, 'SC-1');
  assert.equal(task.status, 'working');
  assert.equal(task.needs, '');
  assert.equal(task.summary, 'Second follow-up ready');
  assert.equal(task.grants[0].uses, 1);
  assert.equal(r.standing_approvals[0].used, 1);

  // A different action on the same task still comes to the owner.
  const r2 = tasks.update('SC-1', { status: 'needs_you', needs: 'Approve the £50 listing', context: 'Pay £50', action: 'Pay for the listing' });
  assert.equal(r2.approved_by_standing_approval, undefined);
  assert.equal(getTask(db, 'SC-1').status, 'needs_you');

  // The same action on another task still comes to the owner.
  const r3 = tasks.update('SC-2', { status: 'needs_you', needs: 'Approve the email', context: 'To: x', action: 'Send the email' });
  assert.equal(r3.approved_by_standing_approval, undefined);
  assert.equal(getTask(db, 'SC-2').status, 'needs_you');

  // The task page shows it, with Stop; Stop ends it and the next ask comes to the owner.
  const top = taskTop(getTask(db, 'SC-1'), { running: false, options: [] });
  assert.match(top, /class="grant-row"[^>]*action="\/t\/SC-1\/grant\/\d+\/stop"/);
  assert.match(top.replace(/<[^>]+>/g, ''), /Send the email · approved for all of this task · 1 so far/);
  assert.equal(tasks.stopGrant('SC-1', task.grants[0].id).stopped, true);
  await tasks.message('SC-1', 'ok'); // answer the listing question
  const r4 = tasks.update('SC-1', { status: 'needs_you', needs: 'Approve the follow-up to Jo', context: 'To: jo@x', action: 'Send the email' });
  assert.equal(r4.approved_by_standing_approval, undefined);
  assert.equal(getTask(db, 'SC-1').status, 'needs_you');

  // Recorded: the tap, the approved-by-grant ask, then the others.
  const d = decisions(db);
  assert.deepEqual(d.find((x) => x.via === 'standing approval'), { outcome: 'accepted', answer: 'Send the email', via: 'standing approval' });
});

test('a for-today approval ends at UK midnight, and Done ends every approval', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-10T21:00:00Z') });
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Listings', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Approve the listing', context: 'x', action: 'Post the listing', grant: 'today' });
  await tasks.message('SC-1', 'Go ahead for today: Post the listing');
  assert.equal(getTask(db, 'SC-1').grants[0].scope, 'today');
  t.mock.timers.setTime(Date.parse('2026-11-10T23:30:00Z'));
  assert.ok(tasks.update('SC-1', { status: 'needs_you', needs: 'Approve listing 2', context: 'x', action: 'Post the listing' }).approved_by_standing_approval);
  t.mock.timers.setTime(Date.parse('2026-11-11T00:00:01Z'));
  assert.equal(tasks.update('SC-1', { status: 'needs_you', needs: 'Approve listing 3', context: 'x', action: 'Post the listing' }).approved_by_standing_approval, undefined);

  await tasks.create({ brand: 'SC', title: 'Two', brief: 'b', start: false });
  tasks.update('SC-2', { status: 'needs_you', needs: 'Approve', context: 'x', action: 'Send the email', grant: 'task' });
  await tasks.message('SC-2', 'Go ahead for all of this task: Send the email');
  tasks.update('SC-2', { status: 'review', result: 'r', purpose: 'p', next_step: 'nothing' });
  tasks.approve('SC-2');
  assert.equal(getTask(db, 'SC-2').grants.length, 0);
});

const LV = 'https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=connect.euc1.browserbase.com/debug/abc/devtools/page/1';

test('the live browser: only a Browserbase live view link, shown while working or waiting on the owner, gone at review', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Directory signup', brief: 'b', start: false });
  assert.throws(() => tasks.update('SC-1', { status: 'needs_you', needs: 'Tick the box', options: ['Done', "Can't do it"], browser: 'https://evil.example/x' }), /live view link of the browser you are working in/);
  tasks.update('SC-1', { status: 'needs_you', needs: 'Tick the box in the browser below', options: ['Done', "Can't do it"], browser: LV });
  let task = getTask(db, 'SC-1');
  let top = taskTop(task, { running: false, options: ['Done', "Can't do it"] });
  assert.match(top, /<iframe src="https:\/\/www\.browserbase\.com\/devtools-fullscreen\/inspector\.html\?wss=[^"]+&amp;navbar=false"/);
  assert.match(top, /sandbox="allow-same-origin allow-scripts"/);
  assert.match(top, />Full screen</);
  await tasks.message('SC-1', 'Done');
  task = getTask(db, 'SC-1');
  assert.equal(task.status, 'working');
  assert.equal(task.browser_url, LV, 'stays while the agent carries on in it');
  assert.equal(tasks.publicTask(task).browser, 'shown on the task page');
  tasks.update('SC-1', { status: 'review', result: 'r', purpose: 'p', next_step: 'nothing' });
  task = getTask(db, 'SC-1');
  assert.equal(task.browser_url, '');
  assert.ok(!taskTop(task, { running: false, options: [] }).includes('<iframe'));
  // "" takes it off while still working
  tasks.update('SC-1', { status: 'working', summary: 'again', browser: LV });
  tasks.update('SC-1', { summary: 'finished with it', browser: '' });
  assert.equal(getTask(db, 'SC-1').browser_url, '');
});

test('a relayed message (task_message from a chat, an urgent answer) never grants a standing approval: only the owner in the app can (security, 17 Nov 2026)', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Follow-ups', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Approve the follow-up to Dan', context: 'To: dan@x', action: 'Send the email', grant: 'task' });
  await tasks.message('SC-1', 'Go ahead for all of this task: Send the email', { via: 'Telegram' });
  assert.equal(getTask(db, 'SC-1').grants.length, 0);
  const r = tasks.update('SC-1', { status: 'needs_you', needs: 'Approve the follow-up to Sue', context: 'To: sue@x', action: 'Send the email', grant: 'task' });
  assert.equal(r.approved_by_standing_approval, undefined);
  assert.equal(getTask(db, 'SC-1').status, 'needs_you');
  // The owner's own tap in the app still gives it.
  await tasks.message('SC-1', 'Go ahead for all of this task: Send the email');
  assert.equal(getTask(db, 'SC-1').grants.length, 1);
});
