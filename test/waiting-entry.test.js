import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, listTasks, statusCounts } from '../src/db.js';
import { inboxHtml } from '../src/views.js';
import { setup, until, WAIT } from './helpers.js';

// A task that actually needs the owner must never sit under Waiting, and nor must dead or done
// tasks.
// Waiting is only for a task whose next move is an outside party's. Going into it the assistant
// says what is left for the owner and for us (each "nothing"), a task with the owner's question
// unanswered never goes there, a routine's note never flips a status, and what the owner paused or
// snoozed is not listed or counted as a wait.

const H = 3600_000;
const iso = (ms) => new Date(Date.now() + ms).toISOString();

async function fixture(t) {
  const f = setup();
  t.after(() => f.tasks.stop());
  await f.tasks.create({ brand: 'SC', title: 'Acme Supplies refund', brief: 'Email Jordan', start: false });
  return f;
}
const wait = (o = {}) => ({ status: 'waiting', summary: 's', waiting_on: 'Jordan at Acme Supplies', check_at: iso(H), give_up_at: iso(7 * 24 * H), ...o });

test('going into Waiting needs owner_action and our_action, each "nothing"', async (t) => {
  const { db, tasks } = await fixture(t);
  assert.throws(() => tasks.update('SC-1', wait()), /also needs owner_action .* and our_action/);
  assert.throws(() => tasks.update('SC-1', wait({ owner_action: 'nothing' })), /also needs owner_action/);
  assert.equal(getTask(db, 'SC-1').status, 'working', 'nothing landed');
  tasks.update('SC-1', wait({ owner_action: 'Nothing.', our_action: 'none' }));
  assert.equal(getTask(db, 'SC-1').status, 'waiting');
  // Already waiting: a check that moves check_at needs no new declaration.
  tasks.update('SC-1', { status: 'waiting', summary: 'Checked: nothing yet', check_at: iso(2 * H), notify: false });
  assert.equal(getTask(db, 'SC-1').status, 'waiting');
});

test('something for the owner (or a team member, via the owner) to sort is refused and routed to Needs you', async (t) => {
  const { db, tasks } = await fixture(t);
  assert.throws(
    () => tasks.update('SC-1', wait({ owner_action: "Jordan's 15:29 reply: artwork too low quality and the QR crosses a panel join; Priya hasn't replied, decide who sorts it", our_action: 'nothing' })),
    /has something to do or decide .* is never Waiting: status needs_you/,
  );
  assert.equal(getTask(db, 'SC-1').status, 'working');
});

test('work we can still do now is refused; do it first', async (t) => {
  const { db, tasks } = await fixture(t);
  assert.throws(
    () => tasks.update('SC-1', wait({ waiting_on: 'OpenAI photo review', owner_action: 'nothing', our_action: 'contact OpenAI support about the feed domain check' })),
    /there is work for us now .* Do it first while the task stays Working/,
  );
  assert.equal(getTask(db, 'SC-1').status, 'working');
});

test("a Needs you task the owner hasn't answered is never moved to Waiting; after their answer it can be", async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'needs_you', needs: 'Taylor on it, or you?', options: ['Taylor', 'You'], summary: 's' });
  assert.throws(() => tasks.update('SC-1', wait({ owner_action: 'nothing', our_action: 'nothing' })), /hasn't answered "Taylor on it, or you\?" yet/);
  assert.equal(getTask(db, 'SC-1').status, 'needs_you');
  assert.equal(getTask(db, 'SC-1').needs, 'Taylor on it, or you?', 'the question is kept');
  await tasks.message('SC-1', 'Taylor');
  tasks.update('SC-1', wait({ owner_action: 'nothing', our_action: 'nothing' }));
  assert.equal(getTask(db, 'SC-1').status, 'waiting');
});

test('questions open: never moved to Waiting', async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'needs_you', needs: 'Two decisions', summary: 's', questions: [{ question: 'A?', options: ['Yes', 'No'] }, { question: 'B?', options: ['Yes', 'No'] }] });
  assert.throws(() => tasks.update('SC-1', wait({ owner_action: 'nothing', our_action: 'nothing' })), /has questions open on it/);
  assert.equal(getTask(db, 'SC-1').status, 'needs_you');
});

test('the app\'s own moves (system) are not held to the declaration', async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update('SC-1', { ...wait(), system: true });
  assert.equal(getTask(db, 'SC-1').status, 'waiting');
});

test('a context sent with Waiting is kept as the latest note on the card', async (t) => {
  const { db, tasks } = await fixture(t);
  const r = tasks.update('SC-1', wait({ ...WAIT(), waiting_on: 'Jordan at Acme Supplies', context: 'Full record of the two emails' }));
  assert.equal(r.context, 'Full record of the two emails');
  assert.equal(r.context_not_kept, undefined);
  tasks.update('SC-1', { status: 'waiting', summary: 'x', check_at: iso(H) });
  assert.equal(getTask(db, 'SC-1').context, 'Full record of the two emails', 'a later update without context leaves it');
});

test('a note on a Waiting task leaves it Waiting (it used to flip it to Working)', async (t) => {
  const { db, adapter, tasks } = await fixture(t);
  tasks.update('SC-1', wait(WAIT({ waiting_on: 'Jordan at Acme Supplies' })));
  await tasks.note('SC-1', 'SENT 15:33 to Jordan, both in Sent.', { source: 'Max' });
  await until(() => adapter.runs.length === 1);
  assert.equal(getTask(db, 'SC-1').status, 'waiting', 'still Waiting while the note is read');
  assert.ok(getTask(db, 'SC-1').check_at, 'its check is kept');
  adapter.status[adapter.runs[0].id] = { status: 'completed' };
  await until(() => !tasks.activeRun(getTask(db, 'SC-1').id));
  assert.equal(getTask(db, 'SC-1').status, 'waiting', 'and after it');
});

test("a note on a Needs you task leaves the owner's question on screen", async (t) => {
  const { db, adapter, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'needs_you', needs: 'Approve the email to Jordan', context: 'Body', action: 'Send the email', summary: 's' });
  await tasks.note('SC-1', 'Jordan replied: price list attached.', { source: 'Inbox routine' });
  await until(() => adapter.runs.length === 1);
  const task = getTask(db, 'SC-1');
  assert.equal(task.status, 'needs_you');
  assert.equal(task.needs, 'Approve the email to Jordan');
  adapter.status[adapter.runs[0].id] = { status: 'completed' };
});

test("the owner's own message still reopens a Waiting task as Working", async (t) => {
  const { db, adapter, tasks } = await fixture(t);
  tasks.update('SC-1', wait(WAIT({ waiting_on: 'Jordan at Acme Supplies' })));
  await tasks.message('SC-1', 'Why is this in waiting???');
  await until(() => adapter.runs.length === 1);
  assert.equal(getTask(db, 'SC-1').status, 'working');
  adapter.status[adapter.runs[0].id] = { status: 'completed' };
});

test('paused or snoozed tasks are not counted or listed as Waiting: their own section on the tab', async (t) => {
  const { db, tasks } = await fixture(t);
  await tasks.create({ brand: 'SC', title: 'Real wait', brief: 'b', start: false });
  tasks.update('SC-2', { status: 'waiting', ...WAIT() });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Pick one', options: ['A', 'B'], summary: 's' });
  tasks.snooze('SC-1');
  const c = statusCounts(db);
  assert.equal(c.waiting, 1);
  assert.equal(c.held, 1);
  assert.equal(c.needs_you, 0);
  const groups = { needs_you: [], review: [], working: [], done: [], waiting: listTasks(db, { status: 'waiting', snoozed: false }), held: listTasks(db, { snoozed: true }) };
  const html = inboxHtml({ groups, counts: c, tab: 'waiting', optionsOf: () => [], nowOf: () => null });
  const panel = html.slice(html.indexOf('id="panel-waiting"'));
  assert.match(html, /id="tab-waiting"[^>]*>.*?<span class="tab-n">1<\/span>/s, 'the tab counts the real wait only');
  const heading = panel.indexOf('Paused or snoozed by you');
  assert.ok(heading > 0, 'held tasks have their own heading');
  assert.ok(panel.indexOf('Real wait') < heading && panel.indexOf('Acme Supplies refund') > heading, 'the real wait first, the held one under its own heading');
  // Only held tasks: the tab says nothing is waiting, and still shows them.
  const only = inboxHtml({ groups: { ...groups, waiting: [] }, counts: { ...c, waiting: 0 }, tab: 'waiting', optionsOf: () => [], nowOf: () => null });
  assert.match(only, /Nothing is waiting on anyone\.<\/p><h3[^>]*>Paused or snoozed by you/);
});
